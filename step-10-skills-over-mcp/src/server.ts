import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Database } from "./db/client";
import { tenantRouter } from "./db/router";
import type { TenantContext } from "./tenant";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerCompanySettings } from "./tools/company-settings";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerMemberTools } from "./tools/members";
import { authForRequest } from "./auth/instance";
import { embedderFor, type Embedder } from "./search/embed";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerFindProducts } from "./tools/find-products";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerWidgets } from "./widgets";
import { registerSkills } from "./skills";
import { registerCompanyPlaybook } from "./tools/company-playbook";

// The MCP server factory. createMcpHandler calls it on EVERY request, so each
// request gets a brand-new McpServer. Keep nothing about a request outside this
// function: anything that must last between calls belongs in a store (D1 for
// sign-in, Neon for sales), never in module scope.
//
// The factory also receives WHO is calling: the tenant context that
// src/index.ts resolved from the verified access token and the member table.
// A server shared between requests would leak one user's context into
// another's calls, which is one more reason the server is never hoisted out of here.
export interface ServerOptions {
  // The signed-in user, the company they chose when connecting, their current
  // role there and the company's tier. Never taken from tool arguments.
  tenant: TenantContext;
  // The sales database: the tenant router, which sends each company to the
  // shared database or its own (src/db/router.ts). Tests pass a broken one to
  // check the tools fail safely, and one that connects as a role that bypasses
  // row-level security, to check every query still filters by company on its own.
  db?: Database;
  // Search by meaning: bge-m3 through the AI binding, or the test embedder
  // when the tests set EMBEDDER=test. Every tool gets the SAME one, so a
  // question is always compared with passages from the same model.
  embedder?: Embedder;
}

export function createServer({ tenant, db = tenantRouter(env), embedder = embedderFor(env) }: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-10", version: "0.1.0" });

  // Every sales query runs inside db.forTenant(ctx, ...): one transaction, in
  // the company's own database, with app.tenant_id set to this company, so
  // row-level security limits it to this company's rows, and each query
  // filters by org_id as well.
  const ctx = tenant;

  // The widgets (step 9): one ui:// resource per screen. They hold no data,
  // so they are the same for every company; tools fill them with results.
  registerWidgets(server);

  registerDescribeSchema(server, db, ctx);
  registerAnswerBusinessQuestion(server, db, ctx);
  registerCompareDesigns(server, db, ctx);
  registerListOrders(server, db, ctx);
  registerGetSalesSummary(server, db, ctx);
  registerCreateOrder(server, db, ctx);
  // Opens the OrderForm widget, which calls create_order through the host.
  registerOpenOrderForm(server, db, ctx);
  // Search by meaning (step 8): the company's own policies and products, in
  // the same database and under the same row-level security as everything else.
  registerSearchSalesPolicy(server, db, embedder, ctx);
  registerFindProducts(server, db, embedder, ctx);
  registerAddPolicyDocument(server, db, embedder, ctx);

  // The company's own settings: Neon (through the router) plus a KV cache
  // under org:<orgId>:settings.
  registerCompanySettings(server, db, env.CACHE, ctx);
  // The company's playbook (step 10): targets, product terms, sign-off steps.
  registerCompanyPlaybook(server, db, ctx);

  // Skills over MCP (step 10): the shared monthly-sales-review skill for
  // everyone, plus this company's own company-playbook skill, built from its
  // playbook in Neon for this caller only and cached privately.
  registerSkills(server, db, ctx);

  // Sign-in data stays in D1: only Better Auth's tables live there.
  registerListCompanyMembers(server, env.AUTH_DB, ctx);
  registerListMyCompanies(server, env.AUTH_DB, ctx);
  // Built only when a member tool runs, inside this request.
  registerMemberTools(server, async () => (await authForRequest().$context).adapter, env.BETTER_AUTH_URL, ctx);

  return server;
}
