import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, QueryFn, TenantContext } from "../db/client";
import { databaseError, quoted } from "./shared";

// Records a new sales order: the header in orders and one row per product in
// order_items, in ONE transaction, so either the whole order is saved or none
// of it is. Each line's unit_price is COPIED from the product's current
// list_price, as designed in step 5: the price on the day of sale, which later
// price changes must never rewrite.
//
// The company is never an argument: it comes from the verified token, and
// row-level security refuses a row for any other company anyway.

const MAX_LINES = 20;

const lineSchema = z.strictObject({
  product: z
    .string()
    .trim()
    .min(1, "Each line needs a product name.")
    .max(200, "A product name is at most 200 characters.")
    .describe("The product's exact name, as list_orders or get_sales_summary show it (case doesn't matter)."),
  quantity: z
    .number({ error: "quantity must be a whole number from 1 to 10000." })
    .int("quantity must be a whole number from 1 to 10000.")
    .min(1, "quantity must be a whole number from 1 to 10000.")
    .max(10_000, "quantity must be a whole number from 1 to 10000."),
});

const inputSchema = z.strictObject({
  customer_email: z
    .email({ error: "customer_email must be the customer's email address, like orders@almadina-mart.example." })
    .max(200)
    .describe("The email of an EXISTING customer of your company. This tool doesn't create customers."),
  ordered_on: z
    .iso.date({ error: "ordered_on must be a date like 2026-12-07." })
    .optional()
    .describe("The order date, YYYY-MM-DD. Leave it out for today. It can't be in the future."),
  lines: z
    .array(lineSchema)
    .min(1, "An order needs at least one line.")
    .max(MAX_LINES, `An order has at most ${MAX_LINES} lines.`)
    .refine((lines) => new Set(lines.map((l) => l.product.toLowerCase())).size === lines.length, {
      error: "List each product once; put the total quantity on that one line.",
    })
    .describe(`The products and quantities, 1 to ${MAX_LINES} lines, each product once. Prices are taken from the product list.`),
});

const outputSchema = z.object({
  order_ref: z.string(),
  ordered_on: z.string(),
  customer: z.string(),
  lines: z.array(
    z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.number(), amount: z.number() }),
  ),
  total: z.number(),
});

type Created = z.infer<typeof outputSchema>;
type Outcome = { ok: true; order: Created } | { ok: false; message: string };

const today = () => new Date().toISOString().slice(0, 10);

export function registerCreateOrder(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Record a new sales order for an existing customer of your company: the customer's email, an optional order date (default today) and 1 to 20 lines of product name and quantity. Each line is charged at the product's current list price. The whole order is saved in one step, or nothing is. It writes data, so confirm the customer, products and quantities with the user before calling it, and call it once per order: calling it again creates a second order. It returns the new order number (order_ref) and total.",
      inputSchema,
      outputSchema,
      // It adds a row but never changes or removes one: not read-only, not
      // destructive, and NOT idempotent (a retry makes a second order), so
      // clients know to ask the user before running it.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, ordered_on, lines }) => {
      const on = ordered_on ?? today();
      if (on > today()) {
        return { isError: true, content: [{ type: "text", text: `ordered_on (${on}) is in the future. Use today's date or an earlier one.` }] };
      }
      if (on < "2000-01-01") {
        return { isError: true, content: [{ type: "text", text: `ordered_on (${on}) is too far in the past. Check the date with the user.` }] };
      }

      let outcome: Outcome;
      try {
        outcome = await db.forTenant(ctx, (query) => insertOrder(query, ctx, customer_email.toLowerCase(), on, lines), { readOnly: false });
      } catch (error) {
        return databaseError("create the order", error, { writes: true });
      }

      if (!outcome.ok) return { isError: true, content: [{ type: "text", text: outcome.message }] };
      const order = outcome.order;
      const text = [
        `Created order ${order.order_ref} for ${quoted(order.customer)} on ${order.ordered_on}, total ${order.total}:`,
        ...order.lines.map((l) => `- ${quoted(l.product)}: ${l.quantity} x ${l.unit_price} = ${l.amount}`),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: order };
    },
  );
}

// Everything below runs inside ONE transaction (forTenant with readOnly:
// false). A thrown error anywhere rolls back the header and every line; an
// { ok: false } outcome returns before anything was written.
async function insertOrder(
  query: QueryFn,
  ctx: TenantContext,
  email: string,
  on: string,
  lines: { product: string; quantity: number }[],
): Promise<Outcome> {
  // The same answer whether the customer doesn't exist or belongs to another
  // company: row-level security hides the other company's row, so this query
  // can't even tell the difference, and neither can the caller (lesson 19.10).
  const customer = (
    await query<{ customer_id: number; name: string }>("SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = $2", [
      ctx.orgId,
      email,
    ])
  )[0];
  if (customer === undefined) {
    return {
      ok: false,
      message: `No customer with the email ${quoted(email)} was found in your company. Check the address with the user; this tool can't create customers.`,
    };
  }

  const wanted = lines.map((l) => l.product.toLowerCase());
  const products = await query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [ctx.orgId, wanted],
  );
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const unknown = lines.filter((l) => !byName.has(l.product.toLowerCase())).map((l) => quoted(l.product));
  if (unknown.length > 0) {
    // Help the model recover: the names it may use, from this company only.
    const known = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 25", [ctx.orgId]);
    return {
      ok: false,
      message: `No product named ${unknown.join(", ")} was found in your company. Nothing was saved. Products you can order: ${known.map((k) => quoted(k.name)).join(", ") || "none yet"}.`,
    };
  }

  // Order numbers continue the company's SO-<number> series. The advisory
  // lock (released automatically at COMMIT or ROLLBACK) makes two orders
  // created at the same moment for the same company take turns, so they can't
  // both pick the same next number. hashtext turns the company into the
  // lock's number; another company's orders never wait on this one.
  await query("SELECT pg_advisory_xact_lock(hashtext('create_order:' || $1))", [ctx.orgId]);
  const ref = (
    await query<{ order_ref: string }>(
      `SELECT 'SO-' || (coalesce(max(substring(order_ref FROM 4)::bigint), 10000) + 1) AS order_ref
       FROM orders WHERE org_id = $1 AND order_ref ~ '^SO-[0-9]{1,12}$'`,
      [ctx.orgId],
    )
  )[0]!.order_ref;

  const header = (
    await query<{ order_id: number }>(
      "INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ($1, $2, $3, $4) RETURNING order_id",
      [ctx.orgId, ref, customer.customer_id, on],
    )
  )[0]!;

  // All lines in one statement. unit_price is copied from products.list_price
  // here, in the database, at the moment of the sale.
  const ids = lines.map((l) => byName.get(l.product.toLowerCase())!.product_id);
  const quantities = lines.map((l) => l.quantity);
  const inserted = await query<{ product_id: number; quantity: number; unit_price: number }>(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, l.quantity, p.list_price
     FROM unnest($3::int[], $4::int[]) AS l(product_id, quantity)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
     RETURNING product_id, quantity, unit_price::float8 AS unit_price`,
    [ctx.orgId, header.order_id, ids, quantities],
  );
  // Every line must have landed; otherwise throw, and the header goes too.
  if (inserted.length !== lines.length) throw new Error("create_order: not every order line was inserted");

  const nameOf = new Map(products.map((p) => [p.product_id, p.name]));
  const saved = inserted.map((l) => ({
    product: nameOf.get(l.product_id) ?? "",
    quantity: l.quantity,
    unit_price: l.unit_price,
    amount: Math.round(l.quantity * l.unit_price * 100) / 100,
  }));
  return {
    ok: true,
    order: {
      order_ref: ref,
      ordered_on: on,
      customer: customer.name,
      lines: saved,
      total: Math.round(saved.reduce((sum, l) => sum + l.amount, 0) * 100) / 100,
    },
  };
}
