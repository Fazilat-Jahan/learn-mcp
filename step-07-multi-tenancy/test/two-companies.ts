import { connect, type Connection } from "./auth-flow";
import { seedCompany, withTestDb } from "./db";

// Two companies for the data matrix and the query check, each with a copy of
// the demo data, made recognizable so a leak can't hide:
//   * every name in company B (customers, products, categories, and the
//     customer names in its old spreadsheet) ends with B_MARK, so ANY text
//     from B showing up in A's answers is caught by a substring search;
//   * B's order lines have 7 times the quantity, so any total that mixes in B's
//     numbers (a sum, a count, an average) no longer matches A's known totals.

export const B_MARK = "[company-B-only]";
export const A_REVENUE = 4_190_840;
export const B_REVENUE = 7 * A_REVENUE;
export const ROWS_PER_COMPANY = { customers: 12, categories: 7, products: 10, orders: 360, order_items: 720 };

export interface TwoCompanies {
  a: Connection;
  b: Connection;
  // A customer email and a product name that exist ONLY in company B.
  bOnlyEmail: string;
  bOnlyProduct: string;
}

export async function twoCompanies(): Promise<TwoCompanies> {
  const a = await connect(`matrix-a-${crypto.randomUUID().slice(0, 6)}@example.com`);
  const b = await connect(`matrix-b-${crypto.randomUUID().slice(0, 6)}@example.com`);
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);

  const bOnlyEmail = "secret-buyer@company-b.example";
  await withTestDb(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    await c.query("UPDATE customers SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE products SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE categories SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE staging.flat_sales SET customer_name = customer_name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE order_items SET quantity = quantity * 7 WHERE org_id = $1", [b.orgId]);
    // One customer whose email exists only in B, to try from A.
    await c.query("UPDATE customers SET email = $2 WHERE org_id = $1 AND email = 'orders@almadina-mart.example'", [b.orgId, bOnlyEmail]);
    await c.query("COMMIT");
  });
  return { a, b, bOnlyEmail, bOnlyProduct: `Basmati Rice 5kg ${B_MARK}` };
}

// Every read tool, with arguments that reach every query it can run.
export const READ_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...[
    "monthly_revenue",
    "top_products",
    "top_customers",
    "revenue_by_category",
    "revenue_by_city",
    "average_order_value",
    "repeat_customers",
    "inactive_customers",
    "price_changes",
    "largest_orders",
  ].map((question): [string, Record<string, unknown>] => [
    "answer_business_question",
    { question, limit: 25, ...(question === "inactive_customers" && { from: "2026-10-01", to: "2026-11-30" }) },
  ]),
  ...["customer_cities", "revenue_by_city", "product_catalog", "units_by_product"].map((question): [string, Record<string, unknown>] => [
    "compare_designs",
    { question },
  ]),
  ["list_orders", { limit: 50 }],
  ["list_orders", { limit: 50, customer: "mart" }],
  ["list_orders", { limit: 50, product: "rice", from: "2026-01-01", to: "2026-06-30" }],
  ["get_sales_summary", { group_by: "month", limit: 36 }],
  ["get_sales_summary", { group_by: "product", limit: 36 }],
  ["get_sales_summary", { group_by: "customer", limit: 36 }],
];
