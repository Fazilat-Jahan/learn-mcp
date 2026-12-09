import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "../auth/auth";

// The tenant context: WHO is calling, for WHICH company, with WHAT rights, and
// WHERE that company's data lives. Resolved once per request, at the /mcp gate,
// from the verified access token and the databases, and handed to every tool,
// resource and prompt handler. Nothing the model sends can change it: no tool
// takes a company or user ID as input.
//
//   membership  decides which company's data a call may touch;
//   role        decides what the call may do there;
//   tier        decides which database holds that company's rows (the tenant
//               router reads it; tools never do).
export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  // The role RIGHT NOW, read from the member table on this request, so a
  // demotion takes effect on the next call, not when the token runs out.
  readonly role: Role;
  readonly tier: Tier;
  // For the dedicated tier only: the Worker binding of the company's own
  // Hyperdrive config. Null on the shared tier.
  readonly databaseBinding: DedicatedBinding | null;
  // One ID per request, for logs and for the envelope of any background work
  // this request starts (later steps).
  readonly requestId: string;
}

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

// The Hyperdrive bindings a dedicated company may be routed to. An allowlist,
// so a bad row in the tenants table can never point a company at an arbitrary
// binding (or at the shared database by another name).
export const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
export type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

export interface TenantPlacement {
  tier: Tier;
  databaseBinding: DedicatedBinding | null;
}
export const SHARED_PLACEMENT: TenantPlacement = { tier: "shared", databaseBinding: null };

// The verified JWT claims requireMcpAuth hands us (signature, issuer, audience
// and expiry already checked).
export type AccessTokenClaims = Record<string, unknown>;

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; status: 403 | 503; reason: string };

export interface ResolveDeps {
  authDb: D1Database;
  // Where the company's data lives (src/tenant/placement.ts in the Worker; a
  // fixed answer in unit tests).
  placementOf: (orgId: string) => Promise<TenantPlacement>;
  requestId?: string;
}

export async function resolveTenant(claims: AccessTokenClaims, deps: ResolveDeps): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || userId.length === 0 || typeof orgId !== "string" || orgId.length === 0) {
    // A token from our own auth server always has both. If not, it was issued
    // before companies existed or by something else: ask the user to reconnect.
    return { ok: false, status: 403, reason: "This access token names no user or company. Disconnect and reconnect the server." };
  }

  // Membership and role, from the source of truth, on every request. Never
  // cached: a removed member must lose access on their very next call.
  const row = await deps.authDb
    .prepare("SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (row === null) {
    return {
      ok: false,
      status: 403,
      reason: "You are no longer a member of the company this connection was made for. Reconnect and choose a company you belong to.",
    };
  }

  let placement: TenantPlacement;
  try {
    placement = await deps.placementOf(orgId);
  } catch (error) {
    // Fail closed: without knowing which database holds the company's rows,
    // no call may run (guessing "shared" could write a dedicated company's
    // data into the shared tables).
    console.error("tenant placement lookup failed:", error instanceof Error ? error.message : "unknown error", { orgId });
    return { ok: false, status: 503, reason: "The server couldn't look up your company's database. Nothing was changed. Try again in a moment." };
  }

  return {
    ok: true,
    tenant: {
      orgId,
      userId,
      role: toRole(row.role),
      tier: placement.tier,
      databaseBinding: placement.databaseBinding,
      requestId: deps.requestId ?? crypto.randomUUID(),
    },
  };
}

// Better Auth stores roles as text, possibly several separated by commas
// ("member,admin"). Anyone holding admin (or owner, Better Auth's top role) is
// an admin here; everyone else is a member. Unknown roles get the least rights.
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The context travels to the MCP server factory inside the SDK's AuthInfo,
// whose `extra` field is for exactly this kind of application data.
export function toAuthInfo(token: string, claims: AccessTokenClaims, tenant: TenantContext, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token,
    // azp ("authorized party") is the AI app the token was issued to.
    // requireMcpAuth refuses tokens without it, so it is always present.
    clientId: String(claims.azp),
    scopes: scope.split(" ").filter(Boolean),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { tenant },
  };
}

export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
  // Only reachable if /mcp were served without the auth gate: fail closed.
  if (tenant === undefined) throw new Error("No verified tenant context on this request.");
  return tenant;
}
