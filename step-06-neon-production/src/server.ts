import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { type Database, neonDatabase, type TenantContext } from "./db/client";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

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
  // The sales database: Neon through Hyperdrive, as stockroom_connector. Tests
  // pass a broken one to check the tools fail safely, and one that connects
  // as a role that bypasses row-level security, to check every query still
  // filters by company on its own.
  db?: Database;
}

export function createServer({ identity, db = neonDatabase(env.HYPERDRIVE.connectionString) }: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });

  // Every sales query runs inside db.forTenant(ctx, ...): one transaction
  // with app.tenant_id set to this company, so row-level security limits it
  // to this company's rows, and each query filters by org_id as well.
  const ctx: TenantContext = { orgId: identity.orgId, userId: identity.userId };
  registerDescribeSchema(server, db, ctx);
  registerAnswerBusinessQuestion(server, db, ctx);
  registerCompareDesigns(server, db, ctx);
  registerListOrders(server, db, ctx);
  registerGetSalesSummary(server, db, ctx);
  registerCreateOrder(server, db, ctx);

  // Sign-in data stays in D1: only Better Auth's tables live there.
  registerListCompanyMembers(server, env.AUTH_DB, identity);

  return server;
}
