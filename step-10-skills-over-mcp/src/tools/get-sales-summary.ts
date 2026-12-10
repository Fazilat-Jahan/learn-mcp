import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Database, TenantContext } from "../db/client";
import { LINES } from "./answer-business-question";
import { type GroupBy, salesSummaryInput, salesSummaryOutput, type SalesTotals } from "../schemas/sales";
import { widgetFor } from "../widgets";
import { databaseError, quoted } from "./shared";

// Totals grouped by month, product or customer: the answer to "how are sales
// doing?" in a few dozen rows, however many orders there are. It reuses LINES
// from answer_business_question ($1 company, $2 from, $3 to), so both tools
// count a sale the same way.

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

// The input and output schemas live in src/schemas/sales.ts, shared with the
// SalesChart widget.
const inputSchema = salesSummaryInput;
const outputSchema = salesSummaryOutput;

type Totals = SalesTotals;
interface GroupRow {
  key: string;
  orders: number;
  units: number;
  revenue: number;
  total_groups: number;
}

export function registerGetSalesSummary(server: McpServer, db: Database, ctx: TenantContext): void {
  // registerAppTool: registerTool plus _meta.ui.resourceUri, which shows the
  // SalesChart widget with the result in hosts that render MCP Apps.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Show your company's sales totals as a bar chart: revenue per month (a trend over time), or the top products or top customers by revenue (a ranking), with each group's orders, units and share, plus the grand totals for the period. Use it for 'how are sales doing?', 'revenue by month this year', 'our best-selling products', 'who are our biggest customers?', or whenever the user asks for a chart or graph of sales. In the chart the user can switch between month, product and customer. Returns at most 36 groups. Not for individual orders: use list_orders, which shows a table. It reads only. Amounts are in your company's currency: get_company_settings says which one, so don't assume a currency.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetFor("sales-chart"),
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
