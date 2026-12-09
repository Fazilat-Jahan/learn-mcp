import { sharedMember } from "./fixtures";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, neonDatabase, type QueryFn } from "../src/db/client";
import { createServer } from "../src/server";
import { type Connection, connect } from "./auth-flow";
import { seedCompany, withTestDb } from "./db";
import { asUser, callTool, type Fetcher } from "./mcp-client";

// list_orders, get_sales_summary and create_order (prompts 4 and 5), called
// through the real Worker by a signed-in user, against the test branch, as
// stockroom_connector through the HYPERDRIVE binding.

interface Order {
  order_ref: string;
  ordered_on: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface OrderPage {
  orders: Order[];
  nextCursor: string | null;
  matching: { orders: number; revenue: number; first_order: string | null; last_order: string | null };
}
interface Summary {
  groups: { key: string; orders: number; units: number; revenue: number; share_pct: number }[];
  totalGroups: number;
  totals: { orders: number; units: number; revenue: number };
}
interface Created {
  order_ref: string;
  ordered_on: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
}

const TOTAL_REVENUE = 4_190_840;
const AL_MADINA = "orders@almadina-mart.example";
let n = 5000;

// Each describe block gets its own company, so creating orders in one can't
// change the totals another checks.
async function companyWithDemoData(label: string): Promise<{ who: Connection; as: Fetcher }> {
  const who = await connect(`${label}-${crypto.randomUUID().slice(0, 6)}@example.com`);
  await seedCompany(who.orgId);
  return { who, as: asUser(who.token) };
}

describe("list_orders", () => {
  let as: Fetcher;
  beforeAll(async () => {
    ({ as } = await companyWithDemoData("list-orders"));
  }, 120_000);

  const list = (args: Record<string, unknown>) => callTool<OrderPage>(n++, "list_orders", args, as);

  it("pages through all 360 orders with the cursor, newest first, with no order twice or missed", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await list({ limit: 50, ...(cursor && { cursor }) });
      const page = response.result!.structuredContent!;
      expect(page.orders.length).toBeLessThanOrEqual(50);
      expect(page.matching.orders).toBe(360);
      seen.push(...page.orders);
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 20);

    expect(pages).toBe(8); // 7 full pages of 50, then 10
    expect(seen).toHaveLength(360);
    expect(new Set(seen.map((o) => o.order_ref)).size).toBe(360);
    const dates = seen.map((o) => o.ordered_on);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(Math.round(seen.reduce((s, o) => s + o.total, 0))).toBe(TOTAL_REVENUE);
  });

  it("returns a small first page by default, with a summary of everything that matches", async () => {
    const response = await list({});
    const page = response.result!.structuredContent!;
    expect(page.orders).toHaveLength(20);
    expect(page.nextCursor).not.toBeNull();
    expect(page.matching).toEqual({ orders: 360, revenue: TOTAL_REVENUE, first_order: "2025-12-01", last_order: expect.any(String) });
    expect(response.result!.content[0]!.text).toContain("360 orders match");
  });

  it("filters by date range, customer and product, and the filters combine", async () => {
    const november = (await list({ from: "2026-11-01", to: "2026-11-30", limit: 50 })).result!.structuredContent!;
    expect(november.orders.every((o) => o.ordered_on >= "2026-11-01" && o.ordered_on <= "2026-11-30")).toBe(true);
    expect(november.matching.orders).toBeGreaterThan(0);

    const madina = (await list({ customer: "al-madina", limit: 50 })).result!.structuredContent!;
    expect(madina.matching.orders).toBeGreaterThan(0);
    expect(madina.orders.every((o) => o.customer === "Al-Madina Mart")).toBe(true);

    const basmati = (await list({ product: "basmati" })).result!.structuredContent!;
    expect(basmati.matching.orders).toBe(72);

    const both = (await list({ customer: "al-madina", product: "basmati" })).result!.structuredContent!;
    expect(both.matching.orders).toBeLessThanOrEqual(Math.min(madina.matching.orders, basmati.matching.orders));
  });

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    const page = (await list({ customer: "%%" })).result!.structuredContent!;
    expect(page.matching.orders).toBe(0);
  });

  it("refuses a forged cursor and a reversed date range with a clear, recoverable error", async () => {
    const forged = await list({ cursor: "not-a-real-cursor" });
    expect(forged.result?.isError).toBe(true);
    expect(forged.result?.content[0]?.text).toContain("without a cursor");

    const reversed = await list({ from: "2026-11-30", to: "2026-11-01" });
    expect(reversed.result?.isError).toBe(true);
    expect(reversed.result?.content[0]?.text).toContain("Swap them");
  });

  it("rejects unknown arguments and out-of-range limits before touching the database", async () => {
    for (const args of [{ org_id: "someone-else" }, { limit: 0 }, { limit: 51 }, { sql: "SELECT 1" }]) {
      const response = await list(args);
      expect(response.result?.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("get_sales_summary", () => {
  let as: Fetcher;
  beforeAll(async () => {
    ({ as } = await companyWithDemoData("summary"));
  }, 120_000);

  const summarize = async (args: Record<string, unknown>) =>
    (await callTool<Summary>(n++, "get_sales_summary", args, as)).result!.structuredContent!;

  it("groups by month: twelve months in date order that add up to the total", async () => {
    const s = await summarize({ group_by: "month" });
    expect(s.groups.map((g) => g.key)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    expect(s.totals).toMatchObject({ orders: 360, revenue: TOTAL_REVENUE });
    expect(Math.round(s.groups.reduce((sum, g) => sum + g.revenue, 0))).toBe(TOTAL_REVENUE);
  });

  it("keeps the most recent months when limited, and says how many were left out", async () => {
    const s = await summarize({ group_by: "month", limit: 3 });
    expect(s.groups.map((g) => g.key)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(s.totalGroups).toBe(12);
  });

  it("ranks products and customers by revenue, with shares of the whole period", async () => {
    const products = await summarize({ group_by: "product", limit: 36 });
    expect(products.groups).toHaveLength(10);
    const revenues = products.groups.map((g) => g.revenue);
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
    expect(Math.round(products.groups.reduce((s, g) => s + g.share_pct, 0))).toBe(100);

    const customers = await summarize({ group_by: "customer", limit: 5 });
    expect(customers.groups).toHaveLength(5);
    expect(customers.totalGroups).toBe(12);
    // The grand totals cover every customer, not just the five shown.
    expect(customers.totals.revenue).toBe(TOTAL_REVENUE);
  });

  it("narrows to a date range", async () => {
    const s = await summarize({ group_by: "month", from: "2026-11-01", to: "2026-11-30" });
    expect(s.groups.map((g) => g.key)).toEqual(["2026-11"]);
    expect(s.totals.revenue).toBe(s.groups[0]!.revenue);
  });
});

describe("create_order", () => {
  let who: Connection;
  let as: Fetcher;
  beforeAll(async () => {
    ({ who, as } = await companyWithDemoData("create-order"));
  }, 120_000);

  const create = (args: Record<string, unknown>, fetcher: Fetcher = as) => callTool<Created>(n++, "create_order", args, fetcher);
  const orderCount = () =>
    withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [who.orgId])).rows[0]!.n);

  it("creates the order and its lines, copying today's list price into unit_price", async () => {
    const response = await create({
      customer_email: AL_MADINA,
      ordered_on: "2026-12-01",
      lines: [
        { product: "Basmati Rice 5kg", quantity: 3 },
        { product: "white sugar 1kg", quantity: 10 }, // any case
      ],
    });
    expect(response.result?.isError, response.result?.content[0]?.text).toBeFalsy();
    const order = response.result!.structuredContent!;
    expect(order).toMatchObject({ order_ref: "SO-10361", ordered_on: "2026-12-01", customer: "Al-Madina Mart", total: 3 * 1850 + 10 * 155 });
    expect(order.lines).toHaveLength(2);

    // What is stored: the header and both lines, for this company, at list price.
    const stored = await withTestDb(async (c) =>
      (
        await c.query<{ product: string; quantity: number; unit_price: string; list_price: string }>(
          `SELECT p.name AS product, i.quantity, i.unit_price::text, p.list_price::text
           FROM orders AS o
           JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
           JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
           WHERE o.org_id = $1 AND o.order_ref = 'SO-10361' ORDER BY p.name`,
          [who.orgId],
        )
      ).rows,
    );
    expect(stored).toEqual([
      { product: "Basmati Rice 5kg", quantity: 3, unit_price: "1850.00", list_price: "1850.00" },
      { product: "White Sugar 1kg", quantity: 10, unit_price: "155.00", list_price: "155.00" },
    ]);

    // And list_orders shows it first.
    const page = await callTool<OrderPage>(n++, "list_orders", { limit: 1 }, as);
    expect(page.result!.structuredContent!.orders[0]).toMatchObject({ order_ref: "SO-10361", lines: 2, units: 13 });
  });

  it("numbers orders created at the same moment one after another, never twice", async () => {
    const responses = await Promise.all(
      [1, 2, 3].map(() => create({ customer_email: AL_MADINA, lines: [{ product: "Chana Daal 1kg", quantity: 1 }] })),
    );
    const refs = responses.map((r) => r.result!.structuredContent!.order_ref).sort();
    expect(new Set(refs).size).toBe(3);
  });

  it("refuses an unknown customer or product with a recoverable error, and saves nothing", async () => {
    const before = await orderCount();

    const noCustomer = await create({ customer_email: "nobody@nowhere.example", lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    expect(noCustomer.result?.isError).toBe(true);
    expect(noCustomer.result?.content[0]?.text).toContain("No customer with the email");

    const noProduct = await create({ customer_email: AL_MADINA, lines: [{ product: "Basmati Rice 5kg", quantity: 1 }, { product: "Caviar", quantity: 1 }] });
    expect(noProduct.result?.isError).toBe(true);
    const text = noProduct.result?.content[0]?.text ?? "";
    expect(text).toContain('No product named "Caviar"');
    expect(text).toContain("Nothing was saved");
    expect(text).toContain('"Basmati Rice 5kg"'); // the names it may use instead

    expect(await orderCount()).toBe(before);
  });

  it("validates the input: dates, quantities, duplicate products, empty orders, stray fields", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const bad: [Record<string, unknown>, string][] = [
      [{ customer_email: AL_MADINA, ordered_on: tomorrow, lines: [{ product: "Chana Daal 1kg", quantity: 1 }] }, "in the future"],
      [{ customer_email: AL_MADINA, lines: [{ product: "Chana Daal 1kg", quantity: 0 }] }, "quantity"],
      [{ customer_email: AL_MADINA, lines: [{ product: "Chana Daal 1kg", quantity: 1.5 }] }, "quantity"],
      [{ customer_email: AL_MADINA, lines: [{ product: "Chana Daal 1kg", quantity: 1 }, { product: "chana daal 1kg", quantity: 2 }] }, "each product once"],
      [{ customer_email: AL_MADINA, lines: [] }, "at least one line"],
      [{ customer_email: "not-an-email", lines: [{ product: "Chana Daal 1kg", quantity: 1 }] }, "customer_email"],
      [{ customer_email: AL_MADINA, lines: [{ product: "Chana Daal 1kg", quantity: 1, unit_price: 1 }] }, ""],
      [{ customer_email: AL_MADINA, org_id: "someone-else", lines: [{ product: "Chana Daal 1kg", quantity: 1 }] }, ""],
    ];
    const before = await orderCount();
    for (const [args, message] of bad) {
      const response = await create(args);
      expect(response.result?.isError, JSON.stringify(args)).toBe(true);
      expect(response.result?.content[0]?.text).toContain(message);
    }
    expect(await orderCount()).toBe(before);
  });

  it("is all-or-nothing: if a line fails after the header was inserted, the header is rolled back too", async () => {
    // The real database, except that inserting order lines fails, as a lost
    // connection or a constraint would make it fail mid-transaction.
    const real = neonDatabase(env.HYPERDRIVE.connectionString);
    const failingLines: Database = {
      forTenant: (ctx, work, options) =>
        real.forTenant(
          ctx,
          (query) => {
            const sabotaged: QueryFn = <Row extends object>(sql: string, params?: readonly unknown[]) =>
              sql.trimStart().startsWith("INSERT INTO order_items")
                ? Promise.reject(new Error("simulated failure"))
                : query<Row>(sql, params);
            return work(sabotaged);
          },
          options,
        ),
    };
    const handler = createMcpHandler(() =>
      createServer({ tenant: sharedMember(who), db: failingLines }),
    );
    const broken: Fetcher = (request) => handler(request, env, createExecutionContext());

    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await orderCount();
    const response = await create({ customer_email: AL_MADINA, lines: [{ product: "Masoor Daal 1kg", quantity: 2 }] }, broken);
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Nothing was saved");
    expect(await orderCount()).toBe(before);
  });
});
