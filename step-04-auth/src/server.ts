import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import type { NoteOwner } from "./notes/store";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerNoteResources } from "./resources/notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";

// The MCP server factory. createMcpHandler calls it on EVERY request, so each
// request gets a brand-new McpServer. Keep nothing about a request outside this
// function: anything that must last between calls belongs in a store (KV, D1,
// Neon or a Durable Object), never in module scope.
//
// From this step the factory also receives WHO is calling: the identity that
// src/index.ts built from the verified access token and the member table. A
// server shared between requests would leak one user's identity into another's
// calls, which is one more reason the server is never hoisted out of here.
export interface ServerOptions {
  // The signed-in user, the company they chose when connecting, and their
  // current role there. Never taken from tool arguments.
  identity: Identity;
  // Called after a note is created or deleted, so clients listening for
  // resource list changes can re-read the list. index.ts passes the handler's
  // notify control; tests pass a spy.
  onNotesChanged: () => void;
}

export function createServer({ identity, onNotesChanged }: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.1.0" });

  // Every notes call is scoped to this one owner.
  const owner: NoteOwner = { orgId: identity.orgId, userId: identity.userId };

  registerListNotes(server, env.NOTES, owner);
  registerGetNote(server, env.NOTES, owner);
  registerCreateNote(server, env.NOTES, owner, onNotesChanged);
  registerDeleteNote(server, env.NOTES, owner, onNotesChanged);
  registerListCompanyMembers(server, env.AUTH_DB, identity);

  registerNoteResources(server, env.NOTES, owner);

  registerSummarizeNotes(server);

  return server;
}
