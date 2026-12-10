import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { type Database, neonDatabase } from "../src/db/client";
import { createServer } from "../src/server";
import { TEST_TENANT } from "./fixtures";
import { callTool, type Fetcher, rpc } from "./mcp-client";

// A database where every call fails, the way Neon can on a network fault or
// while a branch is suspended. The secret-looking text stands in for internal
// detail (hosts, users) that must never reach the model.
const brokenDatabase: Database = {
  async forTenant() {
    throw new Error("connect ECONNREFUSED [internal: ep-secret-host.neon.tech user neondb_owner]");
  },
};

// The real server, wired to the broken database.
const handler = createMcpHandler(() => createServer({ tenant: TEST_TENANT, db: brokenDatabase }));
const down: Fetcher = (request) => handler(request, env, createExecutionContext());

describe("when the sales database fails", () => {
  let log: MockInstance<typeof console.error>;
  beforeEach(() => {
    log = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await callTool(0, "describe_schema", {}, down); // cold-start warm-up
  }, 60_000);

  it.each([
    ["describe_schema", {}],
    ["answer_business_question", { question: "top_products" }],
    ["compare_designs", { question: "customer_cities" }],
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "month" }],
    ["get_company_playbook", {}],
  ])("%s returns a safe, recoverable tool error", async (name, args) => {
    const response = await callTool(1, name, args, down);
    expect(response.error).toBeUndefined(); // a tool error, not a protocol error
    expect(response.result?.isError).toBe(true);
    const text = response.result?.content[0]?.text ?? "";
    expect(text).toContain("the sales database didn't respond");
    expect(text).toContain("Nothing was changed");
    expect(text).toContain("try again");
    expect(text).not.toContain("internal");
    expect(text).not.toContain("neon.tech");
  });

  it("still lists the shared skill, and fails the company playbook safely (step 10)", async () => {
    const listed = await rpc<{ skills: { uri: string }[] }>(3, "skills/list", {}, undefined, down);
    expect(listed.result?.skills.map((s) => s.uri)).toEqual(["skill://stockroom/monthly-sales-review/SKILL.md"]);
    const uri = "skill://stockroom/company-playbook/SKILL.md";
    for (const response of [await rpc(4, "skills/get", { uri }, undefined, down), await rpc(5, "resources/read", { uri }, uri, down)]) {
      expect(response.error?.message).toContain("Try again");
      expect(JSON.stringify(response)).not.toContain("internal");
      expect(JSON.stringify(response)).not.toContain("neon.tech");
    }
  });

  it("logs the real error for the developer", async () => {
    await callTool(2, "describe_schema", {}, down);
    expect(String(log.mock.calls[0]?.[1])).toContain("ECONNREFUSED");
  });
});

describe("the real driver, when Postgres can't be reached", () => {
  // Port 1 on this machine: nothing listens there, so the connection is refused
  // at once. This runs src/db/client.ts itself (connect, error listener,
  // cleanup), not a stand-in.
  const unreachable = neonDatabase("postgresql://nobody:not-a-password@127.0.0.1:1/neondb");
  const handlerToNowhere = createMcpHandler(() => createServer({ tenant: TEST_TENANT, db: unreachable }));
  const nowhere: Fetcher = (request) => handlerToNowhere(request, env, createExecutionContext());

  it("turns a refused connection into the same safe tool error, without leaking the address or password", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await callTool(1, "answer_business_question", { question: "top_products" }, nowhere);
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    const text = response.result?.content[0]?.text ?? "";
    expect(text).toContain("the sales database didn't respond");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("not-a-password");
  });
});

describe("logging a database error", () => {
  // A unique violation as pg reports it: Postgres puts the row's values in
  // `detail`. Logs are read by people and tools that must not see one
  // company's rows (lesson 19.10), so only the message and code may be logged.
  const leaky = Object.assign(new Error('duplicate key value violates unique constraint "orders_org_id_order_ref_key"'), {
    code: "23505",
    detail: "Key (org_id, order_ref)=(org_secret_company, SO-99999) already exists.",
    where: "SQL statement INSERT INTO orders ...",
  });
  const leakyDatabase: Database = {
    async forTenant() {
      throw leaky;
    },
  };
  const leakyHandler = createMcpHandler(() => createServer({ tenant: TEST_TENANT, db: leakyDatabase }));
  const leakyServer: Fetcher = (request) => leakyHandler(request, env, createExecutionContext());

  it("logs the message and code, never the detail with the row's values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await callTool(1, "create_order", { customer_email: "a@b.example", lines: [{ product: "X", quantity: 1 }] }, leakyServer);
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Nothing was saved");
    const logged = log.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("23505");
    expect(logged).not.toContain("org_secret_company");
    expect(logged).not.toContain("SO-99999");
    expect(JSON.stringify(response)).not.toContain("org_secret_company");
  });
});
