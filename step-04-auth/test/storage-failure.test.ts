import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { registerCreateNote } from "../src/tools/create-note";
import { registerDeleteNote } from "../src/tools/delete-note";
import { registerGetNote } from "../src/tools/get-note";
import { registerListNotes } from "../src/tools/list-notes";
import { TEST_OWNER } from "./fixtures";
import { callTool, type Fetcher } from "./mcp-client";

// A KV namespace where every call fails, the way the real one can on a network
// fault or once the free plan's daily write limit is reached. The secret-looking
// text stands in for internal detail that must never reach the model.
function brokenKv(message: string): KVNamespace {
  const fail = async () => {
    throw new Error(`${message} [internal: shard 7, host kv-int-42]`);
  };
  // Only the four methods the store uses; the cast is safe because nothing else is called.
  return { get: fail, put: fail, delete: fail, list: fail } as unknown as KVNamespace;
}

// The same four tools as the real server, wired to a broken store.
function serverWith(kv: KVNamespace): Fetcher {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "broken-store-test", version: "0.0.0" });
    registerListNotes(server, kv, TEST_OWNER);
    registerGetNote(server, kv, TEST_OWNER);
    registerCreateNote(server, kv, TEST_OWNER, () => {});
    registerDeleteNote(server, kv, TEST_OWNER, () => {});
    return server;
  });
  return (request) => handler(request, env, createExecutionContext());
}

const ID = "note_k3f9x2m7q1ab";

describe("when the notes store fails", () => {
  const down = serverWith(brokenKv("network connection lost"));

  // The real error is logged for the developer. Spy on the log (and keep the
  // test output quiet); a fresh spy per test, because Vitest resets spies between tests.
  let log: MockInstance<typeof console.error>;
  beforeEach(() => {
    log = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await callTool(0, "list_notes", {}, down); // cold-start warm-up
  }, 60_000);

  const calls: [string, Record<string, unknown>, string][] = [
    ["list_notes", {}, "Nothing was changed"],
    ["get_note", { id: ID }, "Nothing was changed"],
    ["create_note", { account: "Karachi Foods", text: "hello" }, "check with list_notes"],
    ["delete_note", { id: ID }, "Nothing was deleted"],
  ];

  it.each(calls)("%s returns a safe, recoverable tool error", async (name, args, outcome) => {
    const response = await callTool(1, name, args, down);
    expect(response.error).toBeUndefined(); // a tool error, not a protocol error
    expect(response.result?.isError).toBe(true);
    const text = response.result?.content[0]?.text ?? "";
    expect(text).toContain("the notes store didn't respond");
    expect(text).toContain(outcome); // says what happened to the data
    expect(text).toContain("Try again"); // and what to do next
    expect(text).not.toContain("internal"); // and leaks nothing
  });

  it("logs the real error for the developer", async () => {
    await callTool(2, "get_note", { id: ID }, down);
    expect(String(log.mock.calls[0]?.[1])).toContain("network connection lost");
  });

  it("tells the model not to retry once the daily limit is reached", async () => {
    const full = serverWith(brokenKv("KV put() limit exceeded for the day."));
    const response = await callTool(3, "create_note", { account: "Karachi Foods", text: "hello" }, full);
    const text = response.result?.content[0]?.text ?? "";
    expect(text).toContain("daily limit");
    expect(text).toContain("00:00 UTC");
    expect(text).not.toContain("Try again in a moment");
  });
});
