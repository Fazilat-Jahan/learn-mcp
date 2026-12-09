import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

// Everything about sign-in is configured in this one file. The Worker, the
// tests and Better Auth's CLI (auth.cli.ts) all build their auth instance with
// createAuth, so the schema the CLI generates always matches what runs.

// The custom claim that carries the company (organization) the user chose when
// they connected. Namespaced, so it can never clash with a standard JWT claim.
export const ORG_CLAIM = "https://learn-mcp.dev/org_id";

// The one permission this server grants. Step 16 splits it per tool.
export const SALES_SCOPE = "sales";

export interface AuthConfig {
  // Better Auth's database: the D1 binding. (The CLI passes an in-memory
  // SQLite database in its place; see auth.cli.ts.)
  database: D1Database;
  // The public origin of this Worker, e.g. https://learn-mcp-step-08.<you>.workers.dev
  baseURL: string;
  // Signs session cookies and the sign-in links. Long, random, secret.
  secret: string;
}

// The MCP endpoint's address. It becomes the access token's audience (`aud`),
// so a token issued for this server is useless anywhere else, and vice versa.
export const mcpResource = (baseURL: string) => `${baseURL}/mcp`;

// The secret signs session cookies and the signed sign-in links. A short or
// missing one would let anyone forge them, and Better Auth falls back to a
// built-in default when none is set, so refuse to start instead (fail closed).
export const MIN_SECRET_LENGTH = 32;

export function createAuth({ database, baseURL, secret }: AuthConfig) {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters. Set it with \`npx wrangler secret put BETTER_AUTH_SECRET\` (or in .dev.vars for npm run dev).`,
    );
  }
  const auth = betterAuth({
    appName: "Stockroom sales (learn-mcp step 07)",
    // Better Auth recognises a D1 binding and talks to it directly.
    database,
    baseURL,
    // The auth routes live under /api/auth (Better Auth's default), so they
    // never collide with /mcp or our own sign-in pages.
    basePath: "/api/auth",
    secret,

    // Email and password: the simplest sign-in to run yourself. No GitHub or
    // Google OAuth app needed; SSO arrives in the optional prompt 9.
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      // A new user is signed in straight away. Real products verify the email
      // address first; we have no email sender yet.
      autoSignIn: true,
    },

    // Only pages on this same origin may call the auth API with cookies.
    trustedOrigins: [baseURL],

    // Slows down password guessing. The counters live in D1, not in the
    // Worker's memory, because each request may hit a different copy of the
    // Worker (book lesson 17.4).
    rateLimit: { enabled: true, storage: "database" },

    advanced: {
      // Cloudflare puts the caller's real IP here; the rate limiter keys on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // Every new user gets a personal company, with themselves as its admin,
    // right after the user row is created. (Sign-in checks again below.)
    databaseHooks: {
      user: {
        create: { after: (user) => ensurePersonalCompany(user) },
      },
    },

    // The JWT plugin owns the signing keys (stored in D1's jwks table) and
    // publishes the public half at /api/auth/jwks, which is how /mcp checks a
    // token's signature. mcp() requires it.
    disabledPaths: [
      // The JWT plugin's own /token route hands a session JWT to whoever holds
      // a session cookie. MCP clients use /oauth2/token instead; turn this one
      // off so the same signing key isn't used for two kinds of token.
      "/token",
    ],

    plugins: [
      jwt({
        // Don't add a `set-auth-jwt` header to every session response, for the
        // same reason as disabling /token above.
        disableSettingJwtHeader: true,
      }),

      // Companies (tenants) and roles. Every user belongs to at least one
      // company, with a role in it. Better Auth's built-in roles are owner,
      // admin and member; we use only admin and member, so a company's creator
      // is made an admin rather than an owner.
      //
      // Invitations: the server sends no email, so an email address is never
      // verified by sign-up. Requiring a verified email before accepting means
      // nobody can sign up with an invited address and take the seat; an
      // operator (or, later, a company's own identity provider) vouches for
      // the address instead. See TENANCY.md, "Known limits".
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // mcp() makes this Worker an OAuth 2.1 authorization server for MCP
      // clients AND serves the protected-resource metadata (RFC 9728) that
      // tells a client which auth server protects /mcp. It is built on Better
      // Auth's oauth-provider plugin, so never add oauthProvider() as well.
      mcp({
        // Our own pages (src/auth/pages.ts). Better Auth sends the browser to
        // them with a signed copy of the OAuth request in the query string.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The protected resource: tokens are issued with aud = this URL.
        resource: mcpResource(baseURL),

        // What a client may ask for. openid/profile/email identify the user,
        // offline_access allows a refresh token, and `sales` is our server's
        // own scope. Only `sales` appears in the protected-resource metadata.
        scopes: ["openid", "profile", "email", "offline_access", SALES_SCOPE],

        // Access tokens live 1 hour (the default, written here so it's a
        // choice): a leaked token stops working soon. Clients refresh silently.
        accessTokenExpiresIn: 3600,

        // After sign-in, the user picks the company this connection is for.
        // Better Auth stores consent per company, and the choice ends up in
        // the access token (customAccessTokenClaims below).
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ session, user, isContinuation }) => {
            // First visit: always ask. On the way back from the page, the
            // browser chose to call /continue, which proves nothing: only skip
            // the page if the active company really is one of the user's.
            if (!isContinuation) {
              // A safety net: if creating the personal company at sign-up
              // failed, create it now, so the page always has one to offer.
              await ensurePersonalCompany(user);
              return true;
            }
            const orgId = activeOrgId(session);
            return orgId === undefined || !(await isMember(database, user.id, orgId));
          },
          consentReferenceId: ({ session }) => {
            const orgId = activeOrgId(session);
            if (orgId === undefined) throw new Error("No company selected for this connection.");
            return orgId;
          },
        },

        // Puts the chosen company into the access token, read by /mcp as the
        // tenant for every call. Refuses to issue a token (including on
        // refresh) if the user is no longer a member of that company.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId) return {};
          if (!(await isMember(database, user.id, referenceId))) {
            // invalid_grant (400) is the OAuth answer for "this grant is no
            // longer good": the client drops its tokens and asks the user to
            // sign in again. A plain Error would surface as a 500.
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "You are no longer a member of the company this connection was made for. Sign in again.",
            });
          }
          return { [ORG_CLAIM]: referenceId };
        },

        // Dynamic Client Registration (DCR): kept only as the fallback the
        // 2026-07-28 spec still allows, for clients that don't support CIMD
        // yet. Open registration (no sign-in) is how MCP clients use it.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A registering MCP client may be a web app or a desktop app; let
        // Better Auth work out which from its redirect URIs.
        clientRegistrationDefaultApplicationType: "infer",

        // The Worker builds the auth instance once per isolate and every
        // isolate shares the same D1 database, so the resource row only needs
        // seeding once per isolate rather than on every request.
        resourceSeedScope: "process",
      }),

      // Client ID Metadata Documents (CIMD), the 2026-07-28 spec's preferred
      // way for an AI app to identify itself: its client_id is the URL of a
      // JSON document describing it, which we fetch and check. Installing this
      // plugin advertises client_id_metadata_document_supported in discovery.
      cimd({
        fetchClientMetadataResource,
        // Apply the rules of the MCP 2026-07-28 revision (CIMD draft-00):
        // client_name and at least one redirect URI are required.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
  // Creates the user's personal company unless they already belong to one.
  // Safe to call more than once: the second call finds the membership.
  async function ensurePersonalCompany(user: { id: string; name: string; email: string }): Promise<void> {
    const anyMembership = await database
      .prepare("SELECT 1 FROM member WHERE userId = ?1 LIMIT 1")
      .bind(user.id)
      .first();
    if (anyMembership !== null) return;
    await auth.api.createOrganization({
      body: {
        name: `${user.name || user.email}'s company`,
        // Slugs must be unique. The user ID alone isn't enough: a user removed
        // from their first personal company gets a new one, and the old one
        // still holds that slug. So add a short random part.
        slug: `personal-${user.id.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`,
        userId: user.id,
      },
    });
  }

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

function activeOrgId(session: Record<string, unknown>): string | undefined {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Membership is read straight from D1's member table.
async function isMember(database: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await database
    .prepare("SELECT 1 FROM member WHERE userId = ?1 AND organizationId = ?2")
    .bind(userId, orgId)
    .first();
  return row !== null;
}
