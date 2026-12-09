import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Database, QueryFn } from "../src/db/client";
import { type Embedder, lexiconEmbedder } from "../src/search/embed";
import { PASSAGE_COUNTS_SQL } from "../src/search/sql";
import { createServer } from "../src/server";
import { TEST_TENANT } from "./fixtures";
import { callTool, type Fetcher } from "./mcp-client";

// The search tools when something under them fails: the embeddings model
// (Workers AI down, or a wrong-length answer), or a library embedded by a
// different model. Like database-failure.test.ts, every failure must reach the
// model as a safe, recoverable tool error, never a raw message with internal
// detail, and never a confident answer made up from nothing.

const ADMIN = { ...TEST_TENANT, role: "admin" as const };

const brokenEmbedder: Embedder = {
  model: lexiconEmbedder.model,
  async embed() {
    throw new Error("AiError: 3040 capacity exceeded [internal: account 0123abcd gateway eu-west]");
  },
};

// A database that runs no SQL: it answers the policy search with no rows and
// the passage count with "16 passages, none from the current model", the
// state after someone changes the model without running npm run embed.
const otherModelLibrary: Database = {
  async forTenant(_ctx, work) {
    const query = (async (sql: string) => (sql === PASSAGE_COUNTS_SQL ? [{ total: 16, current: 0 }] : [])) as QueryFn;
    return work(query);
  },
};

const serve = (options: Parameters<typeof createServer>[0]): Fetcher => {
  const handler = createMcpHandler(() => createServer(options));
  return (request) => handler(request, env, createExecutionContext());
};

describe("when the embeddings model fails", () => {
  const down = serve({ tenant: ADMIN, db: otherModelLibrary, embedder: brokenEmbedder });
  let log: MockInstance<typeof console.error>;
  beforeEach(() => {
    log = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await callTool(0, "find_products", { query: "warm-up" }, down); // cold-start warm-up
  }, 60_000);

  it.each([
    ["search_sales_policy", { question: "Can I give 12% off?" }],
    ["find_products", { query: "something for making roti" }],
    ["add_policy_document", { document_id: "discounts", text: "# Discounts\n1. Up to 5% without approval." }],
  ])("%s returns a safe, recoverable tool error and saves nothing", async (name, args) => {
    const response = await callTool(1, name, args, down);
    expect(response.error).toBeUndefined(); // a tool error, not a protocol error
    expect(response.result?.isError).toBe(true);
    const text = response.result?.content[0]?.text ?? "";
    expect(text).toContain("the embeddings model (Workers AI) didn't respond");
    expect(text).toContain("Nothing was changed");
    expect(text).toContain("Don't answer from general knowledge");
    expect(text).not.toContain("internal");
    expect(text).not.toContain("0123abcd");
    // The real error is logged for the developer.
    expect(String(log.mock.calls[0]?.[1])).toContain("capacity exceeded");
  });
});

describe("when the company's policies were embedded by another model", () => {
  it("refuses to compare across models, and says the library must be re-indexed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const mismatched = serve({ tenant: TEST_TENANT, db: otherModelLibrary, embedder: lexiconEmbedder });
    const response = await callTool(2, "search_sales_policy", { question: "Can I give 12% off?" }, mismatched);
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("embedded with a different model");
    expect(response.result?.content[0]?.text).toContain("npm run embed");
  }, 60_000);
});
