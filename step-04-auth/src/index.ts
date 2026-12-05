import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResource, NOTES_SCOPE } from "./auth/auth";
import { identityFrom, resolveIdentity, toAuthInfo } from "./auth/identity";
import { PAGE_PATHS, renderPage } from "./auth/pages";
import { createServer } from "./server";

const resource = mcpResource(env.BETTER_AUTH_URL);

// The MCP handler, built once when the Worker starts. For each request it calls the factory with
// that request's verified identity (passed in below as authInfo), so every
// McpServer knows exactly one user in one company, and nothing about a user is
// kept between requests.
//
// When a note is created or deleted, handler.notify.resourcesChanged() tells
// every listener on THIS copy of the Worker to re-list. The SDK can't aim it at
// one user, so a listener in another company may hear "something changed" too.
// The hint carries no data, and re-listing only ever returns the listener's own
// notes, so nothing leaks but the moment of a change. Steps 11 and 15 replace
// it with notifications sent per user.
const handler = createMcpHandler((ctx) =>
  createServer({
    identity: identityFrom(ctx.authInfo),
    onNotesChanged: () => handler.notify.resourcesChanged(),
  }),
);

// The auth side, built ONCE per copy of the Worker, on its first request
// rather than at startup: building Better Auth reads D1, and the Workers
// runtime allows no I/O at module load. Like the MCP handler, it holds
// configuration and a handle to D1, never a request's data.
let authApp: ReturnType<typeof buildAuthApp> | undefined;
const getAuthApp = () => (authApp ??= buildAuthApp());

function buildAuthApp() {
  const auth = createAuth({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
  });

  // The /mcp gate. requireMcpAuth checks the bearer token's signature against
  // our own signing keys, its issuer, its audience (it must be THIS server's
  // /mcp) and its expiry. Without a valid token it answers 401 with
  //   WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"
  // which is how Claude and ChatGPT find out where to send the user to sign in.
  const mcpGate = requireMcpAuth(
    auth,
    async (request, claims) => {
      // The token is valid; now check the person still belongs to the company
      // named in it, and read their current role.
      const result = await resolveIdentity(env.AUTH_DB, claims);
      if (!result.ok) return forbidden(result.reason);
      const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return handler.fetch(request, { authInfo: toAuthInfo(token, claims, result.identity, resource) });
    },
    { resource, challengeScopes: [NOTES_SCOPE] },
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
    const { auth, mcpGate, serveAuthServerMetadata, serveOpenIdConfig } = getAuthApp();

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

    const page = PAGE_PATHS[pathname];
    if (page !== undefined && request.method === "GET") return renderPage(page);

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// A valid token for someone who may no longer act in this company. 403 with a
// JSON-RPC error body, like requireMcpAuth's own 401, so clients show the reason.
function forbidden(reason: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: reason }, id: null }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
}
