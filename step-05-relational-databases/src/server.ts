import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { type Database, neonDatabase } from "./db/client";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

// The MCP server factory. createMcpHandler calls it on EVERY request, so each
// request gets a brand-new McpServer. Keep nothing about a request outside this
// function: anything that must last between calls belongs in a store (D1 for
// sign-in, Neon for sales), never in module scope.
//
// The factory also receives WHO is calling: the identity that src/index.ts
// built from the verified access token and the member table. A server shared
// between requests would leak one user's identity into another's calls, which
// is one more reason the server is never hoisted out of here.
export interface ServerOptions {
  // The signed-in user, the company they chose when connecting, and their
  // current role there. Never taken from tool arguments.
  identity: Identity;
  // The sales database. Neon by default; tests pass a broken one to check the
  // tools fail safely.
  db?: Database;
}

export function createServer({ identity, db = neonDatabase(env.DATABASE_URL) }: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.1.0" });

  // Every sales query is scoped to this one company, from the verified token.
  // Step 6 adds row-level security, so Postgres enforces it as well.
  registerDescribeSchema(server, db, identity.orgId);
  registerAnswerBusinessQuestion(server, db, identity.orgId);
  registerCompareDesigns(server, db, identity.orgId);

  // Sign-in data stays in D1: only Better Auth's tables live there.
  registerListCompanyMembers(server, env.AUTH_DB, identity);

  return server;
}
