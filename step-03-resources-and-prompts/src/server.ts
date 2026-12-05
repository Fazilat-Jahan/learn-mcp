import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";
import { registerNoteResources } from "./resources/notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";

// The MCP server factory. createMcpHandler calls it on EVERY request, so each
// request gets a brand-new McpServer. Keep nothing about a request outside this
// function: anything that must last between calls belongs in a store (KV, D1,
// Neon or a Durable Object), never in module scope.
//
// That is why the notes live in Workers KV (env.NOTES) and not in, say, a
// module-level Map. Cloudflare runs many copies of this Worker, in many places,
// and drops idle copies at any time. A note kept in one copy's memory would be
// invisible to the copy that answers the next call, and lost when its copy is
// dropped. KV is one store every copy reads and writes.
export interface ServerOptions {
  // Called after a note is created or deleted, so clients listening for
  // resource list changes can re-read the list. index.ts passes the handler's
  // notify control; tests pass a spy.
  onNotesChanged: () => void;
}

export function createServer({ onNotesChanged }: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });

  registerListNotes(server, env.NOTES);
  registerGetNote(server, env.NOTES);
  registerCreateNote(server, env.NOTES, onNotesChanged);
  registerDeleteNote(server, env.NOTES, onNotesChanged);

  registerNoteResources(server, env.NOTES);

  registerSummarizeNotes(server);

  return server;
}
