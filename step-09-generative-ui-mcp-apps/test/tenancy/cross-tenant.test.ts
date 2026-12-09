import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connect } from "../auth-flow";
import { asConnector, connectClient } from "../db";
import { asUser, callTool, type Fetcher, mcpRequest } from "../mcp-client";
import { READ_CALLS } from "../two-companies";
import { asOwner, B_MARK, B_ONLY_EMAIL, setUpTenants, type Tenants } from "./companies";

// The cross-tenant suite (prompt 7, book lessons 18.13 and 19.12). Company A
// (shared tier) tries to reach company B (dedicated tier) by every route this
// server has. Every attempt must fail. Each check also has a positive control,
// so "nothing came back" can't pass on a tool that returns nothing at all.

let t: Tenants;
let asA: Fetcher;
let asB: Fetcher;
let n = 20_000;

beforeAll(async () => {
  t = await setUpTenants();
  asA = asUser(t.a.token);
  asB = asUser(t.b.token);
}, 240_000);

const text = (value: unknown) => JSON.stringify(value);

describe("the tenant router puts each company in its own database", () => {
  it("B's rows exist only in the dedicated database, A's only in the shared one", async () => {
    const count = (db: "shared" | "dedicated", orgId: string) =>
      asOwner(db, async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
    expect(await count("dedicated", t.b.orgId)).toBe(360);
    expect(await count("shared", t.b.orgId)).toBe(0);
    expect(await count("shared", t.a.orgId)).toBe(360);
    expect(await count("dedicated", t.a.orgId)).toBe(0);
  });

  it("B's tools read the dedicated database (positive control: B sees its own marked data)", async () => {
    const response = await callTool<{ rows: { customer: string }[] }>(n++, "answer_business_question", { question: "top_customers", limit: 25 }, asB);
    const customers = response.result?.structuredContent?.rows.map((r) => r.customer) ?? [];
    expect(customers.length).toBeGreaterThan(0);
    expect(customers.every((c) => c.endsWith(B_MARK))).toBe(true);
    // And B's placement is cached under B's own key.
    expect(await env.CACHE.get(`org:${t.b.orgId}:tenant`, "json")).toEqual({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("B's writes land in the dedicated database", async () => {
    const created = await callTool<{ orderRef: string }>(
      n++,
      "create_order",
      { customer_email: B_ONLY_EMAIL, lines: [{ product: "Chana Daal 1kg", quantity: 1 }] },
      asB,
    );
    // The product names in B carry the mark, so the plain name is unknown in B.
    expect(created.result?.isError).toBe(true);
    const ok = await callTool<{ order: { orderRef: string } }>(
      n++,
      "create_order",
      { customer_email: B_ONLY_EMAIL, lines: [{ product: `Chana Daal 1kg ${B_MARK}`, quantity: 1 }] },
      asB,
    );
    expect(ok.result?.isError, text(ok.result)).toBeFalsy();
    const shared = await asOwner("shared", async (c) => (await c.query("SELECT 1 FROM orders WHERE org_id = $1", [t.b.orgId])).rowCount);
    expect(shared).toBe(0);
  });
});

describe("company A tries to reach company B", () => {
  it("through every read tool: A sees all of its own data and nothing of B's", async () => {
    for (const [tool, args] of READ_CALLS) {
      const response = await callTool(n++, tool, args, asA);
      expect(response.result?.isError, `${tool} ${text(args)}`).toBeFalsy();
      expect(text(response.result), `${tool} ${text(args)}`).not.toContain(B_MARK);
      expect(text(response.result), tool).not.toContain(B_ONLY_EMAIL);
    }
    const schema = await callTool<{ tables: { name: string; rowsInYourCompany: number }[] }>(n++, "describe_schema", {}, asA);
    expect(schema.result?.structuredContent?.tables.find((x) => x.name === "orders")?.rowsInYourCompany).toBe(360);
  }, 300_000);

  it("with guessed order IDs: a forged list_orders cursor at B's newest order only pages through A's own orders", async () => {
    const newestB = await asOwner("dedicated", async (c) =>
      (await c.query<{ id: number; on: string }>(
        "SELECT order_id AS id, to_char(ordered_on + 1, 'YYYY-MM-DD') AS on FROM orders WHERE org_id = $1 ORDER BY order_id DESC LIMIT 1",
        [t.b.orgId],
      )).rows[0]!,
    );
    const cursor = btoa(JSON.stringify({ on: newestB.on, id: newestB.id + 1 })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const response = await callTool<{ orders: unknown[] }>(n++, "list_orders", { limit: 50, cursor }, asA);
    expect(text(response.result)).not.toContain(B_MARK);
    // B's customer, by an email only B has, is not found from A.
    const byEmail = await callTool<{ orders: unknown[] }>(n++, "list_orders", { customer: B_ONLY_EMAIL }, asA);
    expect(byEmail.result?.structuredContent?.orders ?? []).toHaveLength(0);
  });

  it("by naming B in a tool argument: every tool refuses the unknown argument", async () => {
    const names = ["describe_schema", "list_orders", "open_order_form", "get_company_settings", "list_my_companies", "list_company_members", "update_company_settings"];
    for (const tool of names) {
      for (const field of ["org_id", "orgId", "company", "user_id"]) {
        const response = await callTool(n++, tool, { [field]: t.b.orgId }, asA);
        expect(response.result?.isError, `${tool}.${field}`).toBe(true);
        expect(response.result?.structuredContent, `${tool}.${field}`).toBeUndefined();
      }
    }
  });

  it("through resource and prompt URIs: only the shared widget pages exist, and every guessed URI or prompt is refused", async () => {
    // Step 9 registers the widgets as ui:// resources. They are the same page
    // for every company and carry no data, so A and B list exactly the same
    // resources, and their HTML is identical. The data only ever arrives in a
    // tool result scoped to the caller's company.
    const listAs = async (who: Fetcher) => {
      const response = await who(mcpRequest(n++, "resources/list", {}));
      return (JSON.parse(await response.text()) as { result: { resources: { uri: string }[] } }).result.resources;
    };
    const listedA = await listAs(asA);
    expect(listedA.length).toBeGreaterThan(0);
    expect(listedA.every((r) => r.uri.startsWith("ui://stockroom/"))).toBe(true);
    expect(await listAs(asB)).toEqual(listedA);
    for (const { uri } of listedA) {
      // The page itself (the JSON-RPC ids of the two requests differ).
      const read = async (who: Fetcher) =>
        (JSON.parse(await (await who(mcpRequest(n++, "resources/read", { uri }, uri))).text()) as { result: { contents: { text: string }[] } }).result
          .contents[0]!.text;
      const htmlA = await read(asA);
      expect(htmlA).not.toContain(B_MARK);
      expect(htmlA).not.toContain(t.b.orgId);
      expect(await read(asB)).toEqual(htmlA);
    }

    // Prompts: none registered, so the SDK answers with a JSON-RPC "Method
    // not found" error. Guessed resource URIs: "Resource not found". Either
    // way: an error, and nothing of B's.
    const attempt = async (method: string, params: Record<string, unknown>, name?: string) => {
      const response = await asA(mcpRequest(n++, method, params, name));
      const body = await response.text();
      expect(body, `${method} ${text(params)}`).not.toContain(B_MARK);
      const parsed = JSON.parse(body) as { result?: unknown; error?: { code: number } };
      expect(parsed.error, `${method} ${text(params)}: ${body}`).toBeDefined();
      expect(parsed.result).toBeUndefined();
    };
    for (const uri of [`notes://${t.b.orgId}/1`, `stockroom://org/${t.b.orgId}/settings`, `ui://org/${t.b.orgId}/orders`]) {
      await attempt("resources/read", { uri }, uri);
    }
    await attempt("prompts/list", {});
    await attempt("prompts/get", { name: "company_report", arguments: { org_id: t.b.orgId } }, "company_report");
  });

  it("through KV keys: B's cached settings never reach A, and A can't name B's key", async () => {
    const bSettings = await callTool<{ settings: { currency: string } }>(n++, "get_company_settings", {}, asB);
    expect(bSettings.result?.structuredContent?.settings.currency).toBe("AED");
    expect(await env.CACHE.get(`org:${t.b.orgId}:settings`)).not.toBeNull();

    const aSettings = await callTool<{ configured: boolean }>(n++, "get_company_settings", {}, asA);
    expect(aSettings.result?.structuredContent?.configured).toBe(false);
    expect(text(aSettings.result)).not.toContain("AED");
    // A's admin writing settings writes A's row and clears A's key only.
    await callTool(n++, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1 }, asA);
    expect(await env.CACHE.get(`org:${t.b.orgId}:settings`)).not.toBeNull();
    const bAgain = await callTool<{ settings: { currency: string } }>(n++, "get_company_settings", {}, asB);
    expect(bAgain.result?.structuredContent?.settings.currency).toBe("AED");
  });

  it("with the WHERE clause removed: row-level security alone still blocks B's rows, in both databases", async () => {
    // Shared database, as the connector, company A set: no filter at all.
    await asConnector(t.a.orgId, async (c) => {
      const { rows } = await c.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders");
      expect(rows.map((r) => r.org_id)).toEqual([t.a.orgId]);
      expect((await c.query("SELECT 1 FROM tenants")).rowCount).toBe(0); // A's tier row doesn't exist; B's is hidden
      expect((await c.query("SELECT 1 FROM company_settings WHERE currency = 'AED'")).rowCount).toBe(0);
    });
    // Dedicated database, as the connector: company A set sees nothing of B's,
    // company B set sees B's (positive control), nothing set sees nothing.
    const dedicated = async (orgId: string | null) => {
      const client = await connectClient(env.HYPERDRIVE_ENTERPRISE.connectionString);
      try {
        await client.query("BEGIN READ ONLY");
        if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
        await client.query("ROLLBACK");
        return rows[0]!.n;
      } finally {
        await client.end();
      }
    };
    expect(await dedicated(t.a.orgId)).toBe(0);
    expect(await dedicated(null)).toBe(0);
    expect(await dedicated(t.b.orgId)).toBeGreaterThanOrEqual(360);
  });

  it("by switching to a company the user doesn't belong to: no token can be issued for it", async () => {
    await expect(connect(t.a.email, { existingAccount: true, chooseCompany: () => t.b.orgId })).rejects.toThrow();
  });

  it("a user in both companies, connected for A, only ever sees A; list_my_companies tells them to reconnect for B", async () => {
    const asBoth = asUser(t.bMemberOfA.token);
    const customers = await callTool(n++, "answer_business_question", { question: "top_customers", limit: 25 }, asBoth);
    expect(text(customers.result)).not.toContain(B_MARK);
    const companies = await callTool<{ companies: { current: boolean }[]; howToSwitch: string }>(n++, "list_my_companies", {}, asBoth);
    expect(companies.result?.structuredContent?.companies).toHaveLength(3); // personal, A, B
    expect(companies.result?.structuredContent?.howToSwitch).toContain("reconnect");
    // Reconnecting and choosing B gives a token for B, which sees B's data.
    const forB = await connect(t.bMemberOfA.email, { existingAccount: true, chooseCompany: () => t.b.orgId });
    const bView = await callTool(n++, "answer_business_question", { question: "top_customers", limit: 25 }, asUser(forB.token));
    expect(text(bView.result)).toContain(B_MARK);
  });
});

describe("after removal", () => {
  it("A's admin can't remove B's member (B's people are invisible to A)", async () => {
    const response = await callTool(n++, "remove_member", { email: t.bMember.email }, asA);
    expect(response.result?.content[0]?.text).toContain("isn't a member of your company");
    const stillThere = await callTool(n++, "get_company_settings", {}, asUser(t.bMember.token));
    expect(stillThere.result?.isError).toBeFalsy();
  });

  it("B's member, removed by B's admin, is refused on the next call with the same token", async () => {
    const removed = await callTool(n++, "remove_member", { email: t.bMember.email }, asB);
    expect(removed.result?.isError, text(removed.result)).toBeFalsy();
    const next = await asUser(t.bMember.token)(mcpRequest(n++, "tools/call", { name: "list_orders", arguments: {} }, "list_orders"));
    expect(next.status).toBe(403);
    await next.text();
  });
});
