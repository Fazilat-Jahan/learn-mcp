import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { databaseError, quoted } from "./shared";

// Pages through the caller's orders, newest first, with optional filters.
//
// Why a cursor and not "page 7": a cursor says "continue after this order", so
// an order created while someone is paging can't shift every later page by
// one, and Postgres jumps straight to the spot with the (org_id, ordered_on)
// index instead of counting past every earlier row. Every page also carries a
// short summary of ALL matching orders, so the model can answer "how many?"
// and "how much?" without paging through everything.

const MAX_PAGE = 50;

// The orders that match the filters, for the caller's company only.
// $1 company, $2 from, $3 to, $4 customer text, $5 product text (NULL = no filter).
const MATCHING = `
  WITH matching AS (
    SELECT o.order_id, o.order_ref, o.ordered_on, cu.name AS customer, cu.city
    FROM orders AS o
    JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.ordered_on >= $2::date)
      AND ($3::date IS NULL OR o.ordered_on <= $3::date)
      AND ($4::text IS NULL OR cu.name ILIKE '%' || $4 || '%' OR cu.email ILIKE '%' || $4 || '%')
      AND ($5::text IS NULL OR EXISTS (
        SELECT 1
        FROM order_items AS fi
        JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE '%' || $5 || '%'
      ))
  )`;

// One page. $6/$7 are the cursor (the last order shown: its date and ID), $8
// the page size plus one, so we know whether another page follows.
const PAGE_SQL = `${MATCHING}
  SELECT m.order_id, m.order_ref, to_char(m.ordered_on, 'YYYY-MM-DD') AS ordered_on, m.customer, m.city,
         count(i.product_id)::int AS lines,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS total
  FROM matching AS m
  LEFT JOIN order_items AS i ON i.org_id = $1 AND i.order_id = m.order_id
  WHERE $6::date IS NULL OR (m.ordered_on, m.order_id) < ($6::date, $7::int)
  GROUP BY m.order_id, m.order_ref, m.ordered_on, m.customer, m.city
  ORDER BY m.ordered_on DESC, m.order_id DESC
  LIMIT $8`;

// The summary of every matching order, not just this page.
const SUMMARY_SQL = `${MATCHING}
  SELECT count(DISTINCT m.order_id)::int AS orders,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue,
         to_char(min(m.ordered_on), 'YYYY-MM-DD') AS first_order,
         to_char(max(m.ordered_on), 'YYYY-MM-DD') AS last_order
  FROM matching AS m
  LEFT JOIN order_items AS i ON i.org_id = $1 AND i.order_id = m.order_id`;

// The cursor is opaque to the model: base64url of the last order's date and
// ID. It only ever narrows a query that row-level security and org_id already
// limit to the caller's company, so a forged cursor can skip rows but never
// reach another company's.
interface Cursor {
  on: string;
  id: number;
}
const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
function decodeCursor(text: string): Cursor | undefined {
  try {
    const parsed = JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/"))) as Partial<Cursor>;
    if (typeof parsed.on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.on) && Number.isSafeInteger(parsed.id) && (parsed.id ?? 0) > 0) {
      return { on: parsed.on, id: parsed.id as number };
    }
  } catch {
    // Not base64 or not JSON: treated as invalid below.
  }
  return undefined;
}

// ILIKE treats % and _ as wildcards; escape them so "50%" means the text "50%".
const likeText = (text: string | undefined) => (text === undefined ? null : text.replace(/[\\%_]/g, "\\$&"));

const dateField = (which: "from" | "to") =>
  z.iso
    .date({ error: `${which} must be a date like 2026-11-01.` })
    .optional()
    .describe(`${which === "from" ? "First" : "Last"} order date to include, as YYYY-MM-DD.`);

const inputSchema = z.strictObject({
  from: dateField("from"),
  to: dateField("to"),
  customer: z
    .string()
    .trim()
    .min(2, "customer must be at least 2 characters.")
    .max(100, "customer must be at most 100 characters.")
    .optional()
    .describe("Only orders from customers whose name or email contains this text (case-insensitive), e.g. 'Al-Madina'."),
  product: z
    .string()
    .trim()
    .min(2, "product must be at least 2 characters.")
    .max(100, "product must be at most 100 characters.")
    .optional()
    .describe("Only orders with at least one line for a product whose name contains this text, e.g. 'Basmati'."),
  limit: z
    .number({ error: `limit must be a whole number from 1 to ${MAX_PAGE}.` })
    .int(`limit must be a whole number from 1 to ${MAX_PAGE}.`)
    .min(1, `limit must be a whole number from 1 to ${MAX_PAGE}.`)
    .max(MAX_PAGE, `limit must be a whole number from 1 to ${MAX_PAGE}.`)
    .default(20)
    .describe(`Orders per page, 1 to ${MAX_PAGE}. Default 20.`),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("To get the next page, pass nextCursor from the previous call with the SAME filters. Leave it out for the first page."),
});

const orderSchema = z.object({
  order_ref: z.string(),
  ordered_on: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.number(),
});

const outputSchema = z.object({
  orders: z.array(orderSchema),
  nextCursor: z.string().nullable().describe("Pass this as cursor for the next page; null on the last page."),
  matching: z.object({
    orders: z.number().int().describe("How many orders match the filters in total, across all pages."),
    revenue: z.number(),
    first_order: z.string().nullable(),
    last_order: z.string().nullable(),
  }),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer: z.string().nullable(),
    product: z.string().nullable(),
  }),
});

interface PageRow extends z.infer<typeof orderSchema> {
  order_id: number;
}
type Matching = z.infer<typeof outputSchema>["matching"];

export function registerListOrders(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's sales orders, newest first, one page at a time, with each order's date, customer, number of lines, units and total. Filter by date range, customer (name or email contains) and product (name contains). Each page also gives the number and revenue of ALL matching orders, so you rarely need every page: use those totals for 'how many' or 'how much'. For the next page pass nextCursor back as cursor with the same filters. For totals grouped by month, product or customer use get_sales_summary instead. It reads only.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return { isError: true, content: [{ type: "text", text: `from (${from}) is after to (${to}). Swap them or widen the range.` }] };
      }
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      if (cursor !== undefined && after === undefined) {
        return {
          isError: true,
          content: [{ type: "text", text: "That cursor isn't valid. Call list_orders again without a cursor to start from the first page." }],
        };
      }

      const filters = [ctx.orgId, from ?? null, to ?? null, likeText(customer), likeText(product)];
      let page: PageRow[];
      let matching: Matching;
      try {
        [page, matching] = await db.forTenant(ctx, async (query) => [
          await query<PageRow>(PAGE_SQL, [...filters, after?.on ?? null, after?.id ?? null, limit + 1]),
          (await query<Matching>(SUMMARY_SQL, filters))[0] ?? { orders: 0, revenue: 0, first_order: null, last_order: null },
        ]);
      } catch (error) {
        return databaseError("list orders", error);
      }

      const hasMore = page.length > limit;
      const shown = page.slice(0, limit);
      const last = shown.at(-1);
      const nextCursor = hasMore && last !== undefined ? encodeCursor({ on: last.ordered_on, id: last.order_id }) : null;
      // The internal order_id stays inside the cursor; people use order_ref.
      const orders = shown.map(({ order_id: _id, ...order }) => order);

      const scope = [
        from || to ? `${from ?? "the start"} to ${to ?? "the latest order"}` : "all dates",
        customer === undefined ? "" : `customer contains ${quoted(customer)}`,
        product === undefined ? "" : `product contains ${quoted(product)}`,
      ]
        .filter(Boolean)
        .join(", ");
      const header =
        matching.orders === 0
          ? `No orders match (${scope}).`
          : `${matching.orders} orders match (${scope}), revenue ${matching.revenue}, from ${matching.first_order} to ${matching.last_order}. Showing ${orders.length}${after ? " more" : ""}, newest first:`;
      const lines = orders.map(
        (o) => `- ${o.order_ref} ${o.ordered_on} ${quoted(o.customer)} (${quoted(o.city)}): ${o.lines} lines, ${o.units} units, total ${o.total}`,
      );
      const footer = nextCursor === null ? (orders.length > 0 ? "That is the last page." : "") : "More orders follow: call again with cursor = nextCursor.";

      return {
        content: [{ type: "text", text: [header, ...lines, footer].filter(Boolean).join("\n") }],
        structuredContent: {
          orders,
          nextCursor,
          matching,
          filters: { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null },
        },
      };
    },
  );
}
