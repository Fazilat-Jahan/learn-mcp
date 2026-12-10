import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { mcpResource, SALES_SCOPE } from "./auth/auth";
import { authForRequest } from "./auth/instance";
import { PAGE_PATHS, renderPage } from "./auth/pages";
import { createServer } from "./server";
import { resolveTenant, tenantFrom, toAuthInfo } from "./tenant";
import { placementOf } from "./db/router";

const resource = mcpResource(env.BETTER_AUTH_URL);

// The MCP handler, built once when the Worker starts. For each request it calls the factory with
// that request's tenant context (passed in below as authInfo), so every
// McpServer knows exactly one user in one company, and nothing about a user is
// kept between requests.
const handler = createMcpHandler((ctx) => createServer({ tenant: tenantFrom(ctx.authInfo) }));

// The auth side, built for EACH request (src/auth/instance.ts explains why a
// Better Auth instance kept between requests fails once deployed).
function buildAuthApp() {
  const auth = authForRequest();

  // The /mcp gate. requireMcpAuth checks the bearer token's signature against
  // our own signing keys, its issuer, its audience (it must be THIS server's
  // /mcp) and its expiry. Without a valid token it answers 401 with
  //   WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"
  // which is how Claude and ChatGPT find out where to send the user to sign in.
  const mcpGate = requireMcpAuth(
    auth,
    async (request, claims) => {
      // The token is valid. Now resolve the tenant context ONCE for this
      // request: is the person still a member of the company named in the
      // token, what is their role right now, and where does that company's
      // data live? Every tool, resource and prompt handler gets this context.
      const result = await resolveTenant(claims, { authDb: env.AUTH_DB, placementOf });
      if (!result.ok) return refused(result.status, result.reason);
      const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return handler.fetch(request, { authInfo: toAuthInfo(token, claims, result.tenant, resource) });
    },
    { resource, challengeScopes: [SALES_SCOPE] },
  );

  return {
    auth,
    mcpGate,
    serveAuthServerMetadata: oauthProviderAuthServerMetadata(auth),
    serveOpenIdConfig: oauthProviderOpenIdConfigMetadata(auth),
  };
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    // The sign-in pages are static HTML: serve them BEFORE building Better
    // Auth, which they don't use. Building an instance in a request that never
    // awaits it left a lazily created promise tied to that finished request,
    // and the next sign-up on the same copy of the Worker waited on it forever
    // (found in step 10: test/auth.test.ts hung after "serves the sign-in
    // pages"; see src/auth/instance.ts for the same rule).
    const page = PAGE_PATHS[pathname];
    if (page !== undefined && request.method === "GET") return renderPage(page);

    const { auth, mcpGate, serveAuthServerMetadata, serveOpenIdConfig } = buildAuthApp();

    if (pathname === "/mcp") {
      // Let CORS preflights through untouched: they carry no token by design.
      if (request.method === "OPTIONS") return handler.fetch(request);
      return mcpGate(request);
    }

    // Discovery. The issuer is <origin>/api/auth, so RFC 8414 puts its metadata
    // at /.well-known/oauth-authorization-server/api/auth. Some clients only
    // look at the root, so serve it there too.
    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/oauth-authorization-server/api/auth") {
      return serveAuthServerMetadata(request);
    }
    if (pathname === "/.well-known/openid-configuration" || pathname === "/api/auth/.well-known/openid-configuration") {
      return serveOpenIdConfig(request);
    }
    // The protected-resource metadata (RFC 9728), served by mcp() itself, at
    // both the root and the /mcp-specific path.
    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      return auth.handler(request);
    }

    // Better Auth's API: sign-in, sign-up, organizations, /oauth2/authorize,
    // /oauth2/token, /oauth2/register, /jwks and the rest.
    if (pathname.startsWith("/api/auth/")) return auth.handler(request);

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// A valid token for someone who may no longer act in this company (403), or a
// company whose database we couldn't look up (503). A JSON-RPC error body,
// like requireMcpAuth's own 401, so clients show the reason.
function refused(status: 403 | 503, reason: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: reason }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
