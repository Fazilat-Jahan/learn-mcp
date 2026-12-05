import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./auth";

// Who is calling, as the tools see it. Built once per request from the
// verified access token and the database, never from anything the model sends.
export interface Identity {
  userId: string;
  // The company (Better Auth organization) the user chose when they connected.
  orgId: string;
  // Their role in that company RIGHT NOW, read from the member table on every
  // request, so removing or demoting someone takes effect on their next call
  // even though their token is still valid for up to an hour.
  role: Role;
}

export type Role = "admin" | "member";

// The verified JWT claims requireMcpAuth hands us (signature, issuer, audience
// and expiry already checked).
export type AccessTokenClaims = Record<string, unknown>;

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: string };

export async function resolveIdentity(db: D1Database, claims: AccessTokenClaims): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || userId.length === 0 || typeof orgId !== "string" || orgId.length === 0) {
    // A token from our own auth server always has both. If not, it was issued
    // before companies existed or by something else: ask the user to reconnect.
    return { ok: false, reason: "This access token names no user or company. Disconnect and reconnect the server." };
  }

  const row = await db
    .prepare("SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (row === null) {
    return { ok: false, reason: "You are no longer a member of the company this connection was made for. Reconnect and choose a company you belong to." };
  }
  return { ok: true, identity: { userId, orgId, role: toRole(row.role) } };
}

// Better Auth stores roles as text, possibly several separated by commas
// ("member,admin"). Anyone holding admin (or owner, Better Auth's top role) is
// an admin here; everyone else is a member. Unknown roles get the least rights.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The identity travels to the MCP server factory inside the SDK's AuthInfo,
// whose `extra` field is for exactly this kind of application data.
export function toAuthInfo(token: string, claims: AccessTokenClaims, identity: Identity, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token,
    // azp ("authorized party") is the AI app the token was issued to.
    // requireMcpAuth refuses tokens without it, so it is always present.
    clientId: String(claims.azp),
    scopes: scope.split(" ").filter(Boolean),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { identity },
  };
}

export function identityFrom(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  // Only reachable if /mcp were served without the auth gate: fail closed.
  if (identity === undefined) throw new Error("No verified identity on this request.");
  return identity;
}
