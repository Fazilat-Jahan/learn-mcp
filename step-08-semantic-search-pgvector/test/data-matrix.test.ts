import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { asConnector, connectClient, withTestDb } from "./db";
import { asUser, callTool } from "./mcp-client";
import { A_REVENUE, B_MARK, B_REVENUE, READ_CALLS, ROWS_PER_COMPANY, type TwoCompanies, twoCompanies } from "./two-companies";

// The data matrix (book lesson 19.12): act as one company against EVERY table
// and EVERY tool, and find nothing of another company's. It runs as the role
// the Worker really uses, stockroom_connector through the HYPERDRIVE binding,
// so it tests row-level security and the tools together.
//
// Each cell also has a positive control (company A sees ALL of its own rows,
// with the right totals). A check that only asks "did B's data appear?" would
// pass on a tool that returns nothing at all, and that is exactly how a query
// run outside forTenant fails: row-level security sees no company and fails
// closed, so the query returns nothing.

const TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;
type Table = (typeof TABLES)[number];
// The tables the connector may read at all (0006); on the rest every
// statement must be refused outright.
const READABLE = new Set<Table>(["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"]);
const RLS_VIOLATION = /violates row-level security policy/;

let companies: TwoCompanies;
// A valid new row for company B in each business table, built from B's own
// IDs, so the only thing that can stop the INSERT is row-level security.
let bRow: Record<string, { sql: string; params: unknown[] }>;

beforeAll(async () => {
  companies = await twoCompanies();
  const b = companies.b.orgId;
  const ids = await withTestDb(async (c) => {
    const one = async (sql: string) => (await c.query<Record<string, number>>(sql, [b])).rows[0]!;
    return {
      category: (await one("SELECT category_id AS id FROM categories WHERE org_id = $1 LIMIT 1")).id!,
      customer: (await one("SELECT customer_id AS id FROM customers WHERE org_id = $1 LIMIT 1")).id!,
      // An order and a product not yet on it, so the new line breaks no key.
      line: await one(
        `SELECT o.order_id, p.product_id FROM orders AS o CROSS JOIN products AS p
         WHERE o.org_id = $1 AND p.org_id = $1
           AND NOT EXISTS (SELECT 1 FROM order_items AS i WHERE i.org_id = $1 AND i.order_id = o.order_id AND i.product_id = p.product_id)
         LIMIT 1`,
      ),
    };
  });
  bRow = {
    customers: { sql: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Probe', 'probe@matrix.example', 'Probe')", params: [b] },
    categories: { sql: "INSERT INTO categories (org_id, name) VALUES ($1, 'Probe')", params: [b] },
    products: { sql: "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Probe', 1)", params: [b, ids.category] },
    orders: { sql: "INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ($1, 'SO-PROBE', $2, '2026-01-01')", params: [b, ids.customer] },
    order_items: {
      sql: "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)",
      params: [b, ids.line.order_id, ids.line.product_id],
    },
  };
}, 180_000);

// Runs one statement in a savepoint; returns "ok" plus the row count, or the
// Postgres error code and message, and lets the transaction carry on.
async function run(client: Client, sql: string, params: unknown[] = []): Promise<{ outcome: string; rows: number; message: string }> {
  await client.query("SAVEPOINT cell");
  try {
    const result = await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT cell");
    return { outcome: "ok", rows: result.rowCount ?? 0, message: "" };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT cell");
    const e = error as { code?: string; message?: string };
    return { outcome: e.code ?? "unknown", rows: 0, message: e.message ?? "" };
  }
}

describe("data matrix: every table, as company A (stockroom_connector, company set)", () => {
  for (const table of TABLES) {
    it(`${table}: sees only A's rows, can't touch B's, can't write a row for B`, async () => {
      const { a, b } = companies;
      await asConnector(a.orgId, async (client) => {
        const select = await run(client, `SELECT org_id FROM ${table}`);
        if (!READABLE.has(table)) {
          // No grant at all: every statement is refused before row-level
          // security is even consulted.
          expect(select.outcome).toBe("42501");
          for (const sql of [`UPDATE ${table} SET org_id = org_id`, `DELETE FROM ${table}`, `INSERT INTO ${table} (org_id) VALUES ($1)`]) {
            expect((await run(client, sql, sql.includes("$1") ? [b.orgId] : [])).outcome, sql).toBe("42501");
          }
          return;
        }

        // Read: none of B's rows, and ALL of A's (the positive control).
        const seen = await client.query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`);
        const ownCount = await withTestDb(async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId])).rows[0]!.n);
        expect(seen.rows, "rows of another company are visible").toEqual([{ org_id: a.orgId, n: ownCount }]);
        // Even asking for B by name finds nothing.
        expect((await client.query(`SELECT 1 FROM ${table} WHERE org_id = $1`, [b.orgId])).rowCount).toBe(0);

        if (table === "staging.flat_sales") {
          // Read-only for the connector.
          expect((await run(client, `UPDATE ${table} SET org_id = org_id`)).outcome).toBe("42501");
          expect((await run(client, `DELETE FROM ${table}`)).outcome).toBe("42501");
          return;
        }

        // Update or delete B's rows: nothing matches (USING hides them).
        expect(await run(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [b.orgId])).toMatchObject({ outcome: "ok", rows: 0 });
        expect(await run(client, `DELETE FROM ${table} WHERE org_id = $1`, [b.orgId])).toMatchObject({ outcome: "ok", rows: 0 });

        // Write a row for B, or move one of A's rows to B: refused by WITH CHECK.
        const insert = await run(client, bRow[table]!.sql, bRow[table]!.params);
        expect(insert.outcome, `INSERT of a row for company B into ${table}: ${insert.message || "it succeeded"}`).toBe("42501");
        expect(insert.message).toMatch(RLS_VIOLATION);
        const move = await run(client, `UPDATE ${table} SET org_id = $1 WHERE ctid = (SELECT ctid FROM ${table} LIMIT 1)`, [b.orgId]);
        expect(move.outcome, `moving a row of ${table} to company B: ${move.message || "it succeeded"}`).toBe("42501");
        expect(move.message).toMatch(RLS_VIOLATION);
      });
    });
  }
});

describe("data matrix: no company set fails closed", () => {
  it("sees no rows in any table and can write none", async () => {
    await asConnector(null, async (client) => {
      for (const table of TABLES.filter((t) => READABLE.has(t))) {
        const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0]?.n, table).toBe(0);
      }
      const insert = await run(client, "INSERT INTO categories (org_id, name) VALUES ($1, 'Probe')", [companies.a.orgId]);
      expect(insert.message).toMatch(RLS_VIOLATION);
    });
  });

  it("also after a transaction that set it has ended, on the same connection", async () => {
    const client = await connectClient(env.HYPERDRIVE.connectionString);
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [companies.a.orgId]);
      expect((await client.query("SELECT 1 FROM orders LIMIT 1")).rowCount).toBe(1);
      await client.query("COMMIT");
      // The next transaction on this (pooled) connection: the company is gone.
      const { rows } = await client.query<{ n: number; setting: string | null }>(
        "SELECT count(*)::int AS n, current_setting('app.tenant_id', true) AS setting FROM orders",
      );
      expect(rows[0]).toEqual({ n: 0, setting: "" });
    } finally {
      await client.end();
    }
  });
});

describe("data matrix: every tool, as each company", () => {
  let logs: MockInstance<typeof console.error>[] = [];
  beforeAll(() => {
    logs = [vi.spyOn(console, "error"), vi.spyOn(console, "log"), vi.spyOn(console, "warn")];
  });
  afterAll(() => logs.forEach((l) => l.mockRestore()));

  let n = 7000;
  const call = (who: "a" | "b", tool: string, args: Record<string, unknown>) => callTool<Record<string, unknown>>(n++, tool, args, asUser(companies[who].token));

  for (const [tool, args] of READ_CALLS) {
    it(`${tool} ${JSON.stringify(args)}: A gets an answer with nothing of B's in it`, async () => {
      const response = await call("a", tool, args);
      expect(response.result?.isError, response.result?.content[0]?.text).toBeFalsy();
      expect(JSON.stringify(response)).not.toContain(B_MARK);
    });
  }

  it("positive controls: each company's totals are its own, exactly", async () => {
    for (const [who, revenue] of [["a", A_REVENUE], ["b", B_REVENUE]] as const) {
      const schema = (await call(who, "describe_schema", {})).result?.structuredContent as { tables: { name: string; rowsInYourCompany: number }[] };
      expect(Object.fromEntries(schema.tables.map((t) => [t.name, t.rowsInYourCompany])), who).toEqual(ROWS_PER_COMPANY);

      const average = (await call(who, "answer_business_question", { question: "average_order_value" })).result?.structuredContent as { rows: { orders: number; revenue: number }[] };
      expect(average.rows[0], who).toMatchObject({ orders: 360, revenue });

      const page = (await call(who, "list_orders", { limit: 50 })).result?.structuredContent as { matching: { orders: number; revenue: number } };
      expect(page.matching, who).toMatchObject({ orders: 360, revenue });

      const summary = (await call(who, "get_sales_summary", { group_by: "month" })).result?.structuredContent as { totals: { orders: number; revenue: number } };
      expect(summary.totals, who).toMatchObject({ orders: 360, revenue });
    }
  });

  it("create_order: B's customer is 'not found' for A, word for word like a customer that doesn't exist", async () => {
    const order = (email: string) => call("a", "create_order", { customer_email: email, lines: [{ product: "Chana Daal 1kg", quantity: 1 }] });
    const missing = "nobody-at-all@nowhere.example";
    const ofB = (await order(companies.bOnlyEmail)).result!;
    const none = (await order(missing)).result!;
    expect(ofB.isError).toBe(true);
    expect(ofB.content[0]!.text.replace(companies.bOnlyEmail, "<email>")).toBe(none.content[0]!.text.replace(missing, "<email>"));
  });

  it("create_order: A can't order B's product or write into B, and B's orders are untouched", async () => {
    const bOrders = () =>
      withTestDb(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [companies.b.orgId])).rows[0]!.n);
    const before = await bOrders();
    const response = await call("a", "create_order", { customer_email: "orders@almadina-mart.example", lines: [{ product: companies.bOnlyProduct, quantity: 1 }] });
    expect(response.result?.isError).toBe(true);
    // The unknown product's own name is echoed back, but no OTHER name of B's.
    expect(response.result!.content[0]!.text.replaceAll(companies.bOnlyProduct, "")).not.toContain(B_MARK);
    expect(await bOrders()).toBe(before);
  });

  it("logged nothing of B's while A was calling", () => {
    const logged = logs.flatMap((l) => l.mock.calls.flat()).map(String).join("\n");
    expect(logged).not.toContain(B_MARK);
  });
});
