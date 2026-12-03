import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison with
// ../create-note.ts. See TOOL-DESIGN-COMPARISON.md in the step folder.
//
// It is NOT registered in src/server.ts, so no client ever sees it (the
// tools/list test checks the server offers exactly the four good tools).
// Every problem below is on purpose; the comments name them.

export function registerSaveBad(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // ❌ A vague verb. Saves what? It doesn't contain "note", so a client that
    // searches tool names by the user's words ("add a note") may never find it.
    "save",
    {
      // ❌ No title and no description: the model has only the name and the
      // field names to guess what the tool does and when to use it.
      inputSchema: z.object({
        // ❌ Cryptic names, no .describe(), no limits, nothing required to be non-empty.
        a: z.string(), // the account? the text? the model has to guess
        b: z.string().optional(), // the other one, and optional, so it is often left out
        t: z.string().optional(), // "type"? any string goes: "Call", "phone", "urgent"
      }),
      // ❌ No outputSchema and no annotations, so the host assumes the worst
      // case (it may change or delete data) and can't tell reads from writes.
    },
    async ({ a, b, t }) => {
      // ❌ A guessable ID from the clock: two calls in the same millisecond collide
      // and the second silently overwrites the first.
      const id = String(Date.now());
      // ❌ Talks to KV directly and lets any error escape, so the SDK sends the
      // raw KV error text to the model, with no word on what to do next.
      await kv.put(`note:${id}`, JSON.stringify({ a, b, t }));
      // ❌ A bare "ok": no ID, so the model can't read, cite or delete what it just made.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
