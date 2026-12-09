import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { LINES } from "./answer-business-question";
import { databaseError, quoted } from "./shared";

// Totals grouped by month, product or customer: the answer to "how are sales
// doing?" in a few dozen rows, however many orders there are. It reuses LINES
// from answer_business_question ($1 company, $2 from, $3 to), so both tools
// count a sale the same way.

const GROUP_BY = ["month", "product", "customer"] as const;
type GroupBy = (typeof GROUP_BY)[number];

// Each grouping returns key, orders, units, revenue and total_groups (how many
// groups there are before LIMIT $4, from a window function). Months are the
// most RECENT $4 months (put back in date order below); products and
// customers are the top $4 by revenue.
const GROUP_SQL: Record<GroupBy, string> = {
  month: `${LINES}
    SELECT to_char(date_trunc('month', ordered_on), 'YYYY-MM') AS key,
           count(DISTINCT order_id)::int AS orders, sum(quantity)::int AS units,
           round(sum(amount), 2)::float8 AS revenue, (count(*) OVER ())::int AS total_groups
    FROM lines
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT $4`,
  product: `${LINES}
    SELECT p.name AS key,
           count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units,
           round(sum(l.amount), 2)::float8 AS revenue, (count(*) OVER ())::int AS total_groups
    FROM lines AS l
    JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
    GROUP BY p.product_id, p.name
    ORDER BY revenue DESC, key
    LIMIT $4`,
  customer: `${LINES}
    SELECT cu.name AS key,
           count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units,
           round(sum(l.amount), 2)::float8 AS revenue, (count(*) OVER ())::int AS total_groups
    FROM lines AS l
    JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
    GROUP BY cu.customer_id, cu.name
    ORDER BY revenue DESC, key
    LIMIT $4`,
};

// The grand totals, from the same lines: summing the groups would count an
// order with three products three times.
const TOTALS_SQL = `${LINES}
  SELECT count(DISTINCT order_id)::int AS orders,
         coalesce(sum(quantity), 0)::int AS units,
         coalesce(round(sum(amount), 2), 0)::float8 AS revenue
  FROM lines`;

const dateField = (which: "from" | "to") =>
  z.iso
    .date({ error: `${which} must be a date like 2026-11-01.` })
    .optional()
    .describe(`${which === "from" ? "First" : "Last"} order date to include, as YYYY-MM-DD. Leave it out for no limit.`);

const inputSchema = z.strictObject({
  group_by: z
    .enum(GROUP_BY, { error: "group_by must be month, product or customer." })
    .describe("month: revenue per calendar month; product: best-selling products; customer: biggest customers."),
  from: dateField("from"),
  to: dateField("to"),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 36." })
    .int("limit must be a whole number from 1 to 36.")
    .min(1, "limit must be a whole number from 1 to 36.")
    .max(36, "limit must be a whole number from 1 to 36.")
    .default(12)
    .describe("The most groups to return: the latest months, or the top products or customers by revenue. Default 12."),
});

const groupSchema = z.object({
  key: z.string().describe("The month (YYYY-MM), product name or customer name."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
  share_pct: z.number().describe("This group's share of total revenue, in percent."),
});

const totalsSchema = z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() });

const outputSchema = z.object({
  group_by: z.enum(GROUP_BY),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  groups: z.array(groupSchema),
  totalGroups: z.number().int().describe("How many groups exist; more than groups.length means the rest were left out."),
  totals: totalsSchema,
});

type Totals = z.infer<typeof totalsSchema>;
interface GroupRow {
  key: string;
  orders: number;
  units: number;
  revenue: number;
  total_groups: number;
}

export function registerGetSalesSummary(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize your company's sales for a period as totals grouped by month, product or customer: orders, units, revenue and each group's share of revenue, plus the grand totals. Returns at most 36 groups (the latest months, or the top products or customers by revenue), so it fits any period. Use it for trends and rankings; use list_orders to see individual orders. It reads only. Amounts are in the company's currency (PKR for the demo data).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return { isError: true, content: [{ type: "text", text: `from (${from}) is after to (${to}). Swap them or widen the range.` }] };
      }
      const period = [ctx.orgId, from ?? null, to ?? null];

      let rows: GroupRow[];
      let totals: Totals;
      try {
        [rows, totals] = await db.forTenant(ctx, async (query) => [
          await query<GroupRow>(GROUP_SQL[group_by], [...period, limit]),
          (await query<Totals>(TOTALS_SQL, period))[0] ?? { orders: 0, units: 0, revenue: 0 },
        ]);
      } catch (error) {
        return databaseError("summarize sales", error);
      }

      // Months were fetched newest first (to keep the latest ones); show them in date order.
      if (group_by === "month") rows.reverse();
      const share = (revenue: number) => (totals.revenue > 0 ? Math.round((1000 * revenue) / totals.revenue) / 10 : 0);
      const groups = rows.map(({ key, orders, units, revenue }) => ({ key, orders, units, revenue, share_pct: share(revenue) }));
      const totalGroups = rows[0]?.total_groups ?? 0;

      const range = from || to ? `${from ?? "the start"} to ${to ?? "the latest order"}` : "all dates";
      const label = (key: string) => (group_by === "month" ? key : quoted(key));
      const text =
        groups.length === 0
          ? `No sales for your company in ${range}.`
          : [
              `Sales by ${group_by} (${range}): ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue}.`,
              ...groups.map((g) => `- ${label(g.key)}: revenue ${g.revenue} (${g.share_pct}%), ${g.orders} orders, ${g.units} units`),
              totalGroups > groups.length ? `(${totalGroups - groups.length} more ${group_by}s not shown; raise limit or narrow the dates.)` : "",
            ]
              .filter(Boolean)
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, period: { from: from ?? null, to: to ?? null }, groups, totalGroups, totals },
      };
    },
  );
}
