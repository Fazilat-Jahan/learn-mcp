import { sharedMember } from "./fixtures";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db/client";
import { createServer } from "../src/server";
import { connectClient } from "./db";
import { asUser, callTool, type Fetcher } from "./mcp-client";
import { B_MARK, READ_CALLS, type TwoCompanies, twoCompanies } from "./two-companies";

// The query check: every tool's queries must filter by company ON THEIR OWN.
//
// The data matrix can't catch a query that forgets `org_id = $1`: row-level
// security still hides the other company's rows, so the answers stay right.
// That is the point of row-level security, but it means the second guard is
// silently gone, and the next bug (a policy dropped in a migration, a table
// added without one, a role that bypasses it) leaks.
//
// So here every tool runs as company A against a database connection that
// BYPASSES row-level security: the test branch's owner role, which on Neon has
// BYPASSRLS. With the policies out of the way, only each query's own org_id
// filter stands between A and B's rows. Each answer must be IDENTICAL to the
// one the real server gives (through the connector, with the policies on),
// and must hold nothing of B's.

let companies: TwoCompanies;
let real: Fetcher;
let bypassing: Fetcher;

beforeAll(async () => {
  companies = await twoCompanies();
  const { a } = companies;
  real = asUser(a.token);
  // The same server and tools, for the same company and user, but with a
  // Database that connects as the owner (BYPASSRLS) instead of through Hyperdrive.
  const handler = createMcpHandler(() =>
    createServer({ tenant: sharedMember(a), db: neonDatabase(env.OWNER_DATABASE_URL) }),
  );
  bypassing = (request) => handler(request, env, createExecutionContext());
}, 180_000);

describe("query check: every query filters by company even with row-level security bypassed", () => {
  // Confirm the premise, or the check proves nothing.
  it("the owner connection really does bypass row-level security", async () => {
    const response = await callTool<{ tables: { rowsInYourCompany: number }[] }>(1, "describe_schema", {}, bypassing);
    expect(response.result?.isError).toBeFalsy();
    const owner = await connectClient(env.OWNER_DATABASE_URL);
    try {
      const { rows } = await owner.query<{ bypass: boolean; companies: number }>(
        "SELECT (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass, (SELECT count(DISTINCT org_id)::int FROM orders) AS companies",
      );
      // No company set, yet it sees several companies' orders.
      expect(rows[0]?.bypass).toBe(true);
      expect(rows[0]?.companies).toBeGreaterThanOrEqual(2);
    } finally {
      await owner.end();
    }
  });

  let n = 9000;
  for (const [tool, args] of READ_CALLS) {
    it(`${tool} ${JSON.stringify(args)}: same answer without row-level security`, async () => {
      const withPolicies = await callTool(n++, tool, args, real);
      const withoutPolicies = await callTool(n++, tool, args, bypassing);
      expect(withoutPolicies.result?.isError, withoutPolicies.result?.content[0]?.text).toBeFalsy();
      expect(JSON.stringify(withoutPolicies.result)).not.toContain(B_MARK);
      expect(withoutPolicies.result).toEqual(withPolicies.result);
    });
  }

  it("create_order: B's customer and B's product stay invisible without row-level security too", async () => {
    const customer = await callTool(n++, "create_order", { customer_email: companies.bOnlyEmail, lines: [{ product: "Chana Daal 1kg", quantity: 1 }] }, bypassing);
    expect(customer.result?.isError).toBe(true);
    expect(customer.result?.content[0]?.text).toContain("No customer with the email");

    const product = await callTool(n++, "create_order", { customer_email: "orders@almadina-mart.example", lines: [{ product: companies.bOnlyProduct, quantity: 1 }] }, bypassing);
    expect(product.result?.isError).toBe(true);
    expect(product.result?.content[0]?.text.replaceAll(companies.bOnlyProduct, "")).not.toContain(B_MARK);
  });
});
