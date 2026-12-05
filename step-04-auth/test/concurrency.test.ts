import { beforeAll, describe, expect, it } from "vitest";
import type { Note } from "../src/notes/store";
import { createServer } from "../src/server";
import { TEST_IDENTITY } from "./fixtures";
import { callTool } from "./mcp-client";

describe("notes under concurrent load", () => {
  // Same cold-start warm-up as the other tests: the first call loads the validator.
  beforeAll(async () => {
    await callTool(0, "list_notes", {});
  }, 60_000);

  it("saves 20 concurrent notes, each with its own text and ID", async () => {
    // Zero-padded so no text is a substring of another ("Order 1" vs "Order 10").
    const texts = Array.from({ length: 20 }, (_, i) => `Order ${String(i + 1).padStart(2, "0")}`);

    // Fire all 20 at once, so the requests overlap inside the same Worker isolate.
    const created = await Promise.all(
      texts.map((text, i) => callTool<Note>(i + 1, "create_note", { account: "Concurrent Co", text })),
    );

    const ids = created.map((response, i) => {
      expect(response.error).toBeUndefined();
      expect(response.id).toBe(i + 1);
      expect(response.result?.structuredContent?.text).toBe(texts[i]);
      return response.result?.structuredContent?.id ?? "";
    });
    expect(new Set(ids).size).toBe(20); // no two calls got the same ID

    // Each note reads back from KV with exactly its own text.
    const read = await Promise.all(ids.map((id, i) => callTool<Note>(100 + i, "get_note", { id })));
    read.forEach((response, i) => expect(response.result?.structuredContent?.text).toBe(texts[i]));
    // 40 KV operations against the local simulator, which writes to disk: on a
    // slow disk (such as a Windows drive under WSL) this takes several seconds.
  }, 30_000);
});

describe("createServer", () => {
  // The factory captures the signed-in user, and a shared server
  // would leak one user's identity into another's calls. This guard fails the
  // moment someone hoists the McpServer into module scope.
  it("builds a new McpServer on every call", () => {
    const options = { identity: TEST_IDENTITY, onNotesChanged: () => {} };
    expect(createServer(options)).not.toBe(createServer(options));
  });
});
