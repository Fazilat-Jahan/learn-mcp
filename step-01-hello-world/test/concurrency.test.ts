import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { callTool } from "./mcp-client";

// Calls greet and returns its response, typed with greet's structured result.
function callGreet(id: number, name: string) {
  return callTool<{ greeting: string }>(id, "greet", { name });
}

describe("greet under concurrent load", () => {
  // The first tools/call loads the SDK's schema validator, which can take
  // several seconds on a cold start (much longer on a slow disk). Warm up once
  // with a generous timeout, so the real test keeps Vitest's normal 5 s limit.
  beforeAll(async () => {
    await callGreet(0, "warm-up");
  }, 60_000);

  it("answers 20 concurrent calls, each with its own name", async () => {
    // Zero-padded so no name is a substring of another ("Customer-1" vs "Customer-10").
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${String(i + 1).padStart(2, "0")}`);

    // Fire all 20 at once, so the requests overlap inside the same Worker isolate.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    responses.forEach((response, i) => {
      const name = names[i];
      expect(response.error).toBeUndefined();
      expect(response.id).toBe(i + 1);

      const text = response.result?.content[0]?.text ?? "";
      expect(text).toContain(name);
      expect(response.result?.structuredContent?.greeting).toBe(text);

      // No other caller's name leaked into this response.
      for (const other of names) {
        if (other !== name) expect(text).not.toContain(other);
      }
    });
  });
});

describe("createServer", () => {
  // The concurrency test above can't catch a shared server on its own: greet
  // keeps no per-request data, so a shared server still answers correctly
  // today. From step 4 the factory captures the signed-in user, and a shared
  // server would leak one user's identity into another's calls. This guard
  // fails the moment someone hoists the McpServer into module scope.
  it("builds a new McpServer on every call", () => {
    expect(createServer()).not.toBe(createServer());
  });
});
