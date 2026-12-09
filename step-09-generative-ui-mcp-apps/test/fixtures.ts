import type { TenantContext } from "../src/tenant";

// A made-up caller for the tests that build an MCP server directly, without
// going through sign-in (a broken database, the factory check). The real /mcp route
// never uses this: it resolves the tenant context from a verified token.
export const TEST_TENANT: TenantContext = {
  userId: "user_test",
  orgId: "org_test",
  role: "member",
  tier: "shared",
  databaseBinding: null,
  requestId: "test-request",
};

// The tenant context for a signed-in test user acting as a member of the
// shared tier, for tests that build a server around a special Database.
export function sharedMember(who: { userId: string; orgId: string }): TenantContext {
  return { ...TEST_TENANT, userId: who.userId, orgId: who.orgId };
}
