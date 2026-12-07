import type { Identity } from "../src/auth/identity";

// A made-up caller for the tests that build an MCP server directly, without
// going through sign-in (a broken database, the factory check). The real /mcp route
// never uses this: it builds the identity from a verified token.
export const TEST_IDENTITY: Identity = { userId: "user_test", orgId: "org_test", role: "member" };
