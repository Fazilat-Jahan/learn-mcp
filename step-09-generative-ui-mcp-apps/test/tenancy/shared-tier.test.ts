import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connect, type Connection } from "../auth-flow";
import { seedCompany, withTestDb } from "../db";
import { asUser, callTool } from "../mcp-client";

// Cross-tenant tests: each company sees only its own sales, whatever it asks.
// The company always comes from the verified token; no tool takes one as input.

interface Answer {
  rows: Record<string, string | number | null>[];
  rowCount: number;
}

describe("sales data isolation between companies", () => {
  let alice: Connection; // her company has the demo data
  let bob: Connection; // a member of Alice's company
  let carol: Connection; // her own company, with data of its own
  let dave: Connection; // a brand-new company with no data at all
  let n = 3000;

  beforeAll(async () => {
    alice = await connect(`alice-sales-${crypto.randomUUID().slice(0, 6)}@example.com`);
    carol = await connect(`carol-sales-${crypto.randomUUID().slice(0, 6)}@example.com`);
    dave = await connect(`dave-sales-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const bobFirst = await connect(`bob-sales-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
      .bind(crypto.randomUUID(), alice.orgId, bobFirst.userId, new Date().toISOString())
      .run();
    bob = await connect(bobFirst.email, { existingAccount: true, chooseCompany: () => alice.orgId });

    await seedCompany(alice.orgId);
    await seedCompany(carol.orgId);
    // Make Carol's data recognizably hers: a customer only her company has.
    await withTestDb((c) =>
      c.query("UPDATE customers SET name = 'Carol Secret Customer' WHERE org_id = $1 AND email = 'orders@almadina-mart.example'", [carol.orgId]),
    );
  }, 120_000);

  const customersOf = async (who: Connection) => {
    const response = await callTool<Answer>(n++, "answer_business_question", { question: "top_customers", limit: 25 }, asUser(who.token));
    return response.result?.structuredContent?.rows.map((r) => r.customer) ?? [];
  };

  it("shows each company only its own customers", async () => {
    expect(await customersOf(carol)).toContain("Carol Secret Customer");
    expect(await customersOf(alice)).not.toContain("Carol Secret Customer");
    expect(await customersOf(alice)).toContain("Al-Madina Mart");
  });

  it("lets a member of the same company see that company's data", async () => {
    expect((await customersOf(bob)).sort()).toEqual((await customersOf(alice)).sort());
  });

  it("gives a company with no data empty answers, never someone else's", async () => {
    const asDave = asUser(dave.token);
    const schema = await callTool<{ tables: { rowsInYourCompany: number }[] }>(n++, "describe_schema", {}, asDave);
    expect(schema.result?.structuredContent?.tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);

    for (const question of ["monthly_revenue", "top_customers", "largest_orders", "price_changes"]) {
      const answer = await callTool<Answer>(n++, "answer_business_question", { question }, asDave);
      expect(answer.result?.structuredContent?.rowCount, question).toBe(0);
    }
    const average = await callTool<Answer>(n++, "answer_business_question", { question: "average_order_value" }, asDave);
    expect(average.result?.structuredContent?.rows[0]).toMatchObject({ orders: 0, revenue: 0 });

    const compared = await callTool<{ flat: Answer; normalized: Answer }>(n++, "compare_designs", { question: "customer_cities" }, asDave);
    expect(compared.result?.structuredContent?.flat.rowCount).toBe(0);
    expect(compared.result?.structuredContent?.normalized.rowCount).toBe(0);
    expect(compared.result?.content[0]?.text).toContain("no sales data yet");
  });

  it("offers no argument that could name another company", async () => {
    for (const [tool, args] of [
      ["describe_schema", { orgId: carol.orgId }],
      ["answer_business_question", { question: "top_customers", org_id: carol.orgId }],
      ["compare_designs", { question: "customer_cities", company: carol.orgId }],
      ["list_orders", { org_id: carol.orgId }],
      ["get_sales_summary", { group_by: "month", orgId: carol.orgId }],
      [
        "create_order",
        { customer_email: "orders@almadina-mart.example", lines: [{ product: "Chana Daal 1kg", quantity: 1 }], org_id: carol.orgId },
      ],
    ] as const) {
      const response = await callTool(n++, tool, args, asUser(alice.token));
      expect(response.result?.isError, tool).toBe(true);
      expect(response.result?.structuredContent, tool).toBeUndefined();
    }
  });
});
