import { beforeAll, describe, expect, it } from "vitest";
import { defaultUser } from "./auth-flow";
import { seedCompany } from "./db";
import { callTool } from "./mcp-client";

// The three sales tools, called through the real Worker by a signed-in user
// whose company holds a copy of the demo data, against the real test database.

type Cell = string | number | null;
interface Answer {
  question: string;
  period: { from: string | null; to: string | null };
  columns: string[];
  rows: Record<string, Cell>[];
  rowCount: number;
}
interface Comparison {
  differences: { onlyInFlat: string[]; onlyInNormalized: string[]; changed: { key: string; flat: string | null; normalized: string | null }[] };
  anomalies: { kind: string; detail: string }[];
  flat: { rowCount: number };
  normalized: { rowCount: number };
}
interface Schema {
  tables: {
    name: string;
    rowsInYourCompany: number;
    primaryKey: string[];
    foreignKeys: { columns: string[]; references: { table: string; columns: string[] } }[];
    unique: string[][];
    checks: string[];
    columns: { name: string; nullable: boolean }[];
  }[];
}

const TOTAL_REVENUE = 4_190_840;
let n = 2000;

beforeAll(async () => {
  const user = await defaultUser();
  await seedCompany(user.orgId);
}, 60_000);

describe("describe_schema", () => {
  it("describes the five tables, their keys and the caller's row counts", async () => {
    const response = await callTool<Schema>(n++, "describe_schema", {});
    expect(response.result?.isError).toBeFalsy();
    const tables = response.result?.structuredContent?.tables ?? [];
    expect(tables.map((t) => [t.name, t.rowsInYourCompany])).toEqual([
      ["customers", 12],
      ["categories", 7],
      ["products", 10],
      ["orders", 360],
      ["order_items", 720],
    ]);
    const items = tables.find((t) => t.name === "order_items")!;
    expect(items.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(items.foreignKeys).toContainEqual({ columns: ["org_id", "product_id"], references: { table: "products", columns: ["org_id", "product_id"] } });
    expect(items.checks.join(" ")).toContain("quantity > 0");
    expect(tables.find((t) => t.name === "customers")?.unique).toContainEqual(["org_id", "email"]);
    // The company is part of every key.
    for (const table of tables) expect(table.primaryKey[0], table.name).toBe("org_id");
  });

  it("describes one table on request", async () => {
    const response = await callTool<Schema>(n++, "describe_schema", { table: "products" });
    expect(response.result?.structuredContent?.tables.map((t) => t.name)).toEqual(["products"]);
    expect(response.result?.content[0]?.text).toContain("products (10 rows in your company)");
  });

  it("refuses a table that isn't one of the five", async () => {
    const response = await callTool(n++, "describe_schema", { table: "staging.flat_sales" });
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("table must be one of");
  });
});

describe("answer_business_question", () => {
  const ask = (args: Record<string, unknown>) => callTool<Answer>(n++, "answer_business_question", args);

  it.each([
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
  ])("answers %s", async (question) => {
    const response = await ask({ question, ...(question === "inactive_customers" && { to: "2026-11-30" }) });
    expect(response.result?.isError, response.result?.content[0]?.text).toBeFalsy();
    const answer = response.result?.structuredContent;
    expect(answer?.question).toBe(question);
    expect(answer?.rowCount).toBeGreaterThan(0);
    expect(answer?.rows.length).toBe(answer?.rowCount);
  });

  it("adds up: twelve months, and every view of revenue gives the same total", async () => {
    const monthly = (await ask({ question: "monthly_revenue" })).result!.structuredContent!;
    expect(monthly.rows.map((r) => r.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    const sum = (rows: Record<string, Cell>[]) => Math.round(rows.reduce((s, r) => s + Number(r.revenue), 0));
    expect(sum(monthly.rows)).toBe(TOTAL_REVENUE);
    expect(sum((await ask({ question: "revenue_by_category" })).result!.structuredContent!.rows)).toBe(TOTAL_REVENUE);
    expect(sum((await ask({ question: "revenue_by_city" })).result!.structuredContent!.rows)).toBe(TOTAL_REVENUE);
    const average = (await ask({ question: "average_order_value" })).result!.structuredContent!.rows[0]!;
    expect(average).toMatchObject({ orders: 360, revenue: TOTAL_REVENUE });
  });

  it("respects the limit and the date range", async () => {
    const top = (await ask({ question: "top_products", limit: 3 })).result!.structuredContent!;
    expect(top.rowCount).toBe(3);
    const november = (await ask({ question: "monthly_revenue", from: "2026-11-01", to: "2026-11-30" })).result!.structuredContent!;
    expect(november.rows.map((r) => r.month)).toEqual(["2026-11"]);
    expect(november.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("finds the customer who stopped ordering and the two price changes", async () => {
    const inactive = (await ask({ question: "inactive_customers", to: "2026-11-30" })).result!.structuredContent!;
    expect(inactive.rows.map((r) => r.customer)).toEqual(["Clifton Corner Shop"]);
    expect(inactive.period).toEqual({ from: "2026-09-01", to: "2026-11-30" });
    const prices = (await ask({ question: "price_changes" })).result!.structuredContent!;
    expect(prices.rows).toEqual([
      { product: "Cooking Oil 5L", lowest_price: 2350, highest_price: 2550, current_list_price: 2550, prices_charged: 2 },
      { product: "White Sugar 1kg", lowest_price: 155, highest_price: 165, current_list_price: 155, prices_charged: 2 },
    ]);
  });

  it("reports a reversed date range as a recoverable error", async () => {
    const response = await ask({ question: "monthly_revenue", from: "2026-12-01", to: "2026-01-01" });
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("is after");
  });

  it("never accepts SQL: an unknown question or an extra argument is rejected", async () => {
    const unknown = await ask({ question: "SELECT * FROM customers" });
    expect(unknown.result?.isError).toBe(true);
    expect(unknown.result?.content[0]?.text).toContain("question must be one of");
    const extra = await ask({ question: "top_products", sql: "DROP TABLE customers" });
    expect(extra.result?.isError).toBe(true);
    expect(extra.result?.structuredContent).toBeUndefined();
  });
});

describe("compare_designs", () => {
  const compare = (question: string) => callTool<Comparison>(n++, "compare_designs", { question });

  it("explains why the spreadsheet gave a customer two different cities", async () => {
    const response = await compare("customer_cities");
    const result = response.result!.structuredContent!;
    expect(result.differences.changed).toContainEqual({
      key: "ayesha@ayesha-store.example",
      flat: "Ayesha General Store in Islamabad / Ayesha General Store in Lahore",
      normalized: "Ayesha General Store in Islamabad",
    });
    expect(result.anomalies.some((a) => a.kind === "update anomaly" && a.detail.includes("Islamabad, Lahore"))).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Why:");
  });

  it("shows the spreadsheet's city totals are wrong, and why", async () => {
    const result = (await compare("revenue_by_city")).result!.structuredContent!;
    expect(result.differences.changed.length).toBeGreaterThan(0);
    expect(result.anomalies.map((a) => a.kind)).toEqual(expect.arrayContaining(["1NF violation", "update anomaly"]));
  });

  it("shows list cells pretending to be products, and the price kept on each sale", async () => {
    const result = (await compare("product_catalog")).result!.structuredContent!;
    expect(result.differences.onlyInFlat.some((k) => k.includes(";"))).toBe(true);
    expect(result.normalized.rowCount).toBe(10);
    expect(result.anomalies.map((a) => a.kind)).toContain("price copied on purpose");
  });

  it("shows units missing from the spreadsheet's sums", async () => {
    const result = (await compare("units_by_product")).result!.structuredContent!;
    // Every product's spreadsheet total is lower or missing, never higher.
    for (const change of result.differences.changed) expect(Number(change.flat)).toBeLessThan(Number(change.normalized));
    expect(result.anomalies[0]?.kind).toBe("1NF violation");
  });
});
