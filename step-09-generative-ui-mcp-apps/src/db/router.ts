import { env } from "cloudflare:workers";
import { DEDICATED_BINDINGS, type DedicatedBinding, SHARED_PLACEMENT, type TenantPlacement, tenantKey } from "../tenant";
import { type Database, neonDatabase, type TenantScope } from "./client";

// The tenant router: the ONE place that turns a tenant context into a database
// connection. Tools call db.forTenant(ctx, ...) exactly as in step 6 and never
// learn which tier they are on:
//
//   shared tier     -> HYPERDRIVE, the shared database, rows kept apart by
//                      row-level security with app.tenant_id set per transaction;
//   dedicated tier  -> the company's own Hyperdrive config (named in the
//                      tenants table, checked against an allowlist), pointing
//                      at its own Neon database. Row-level security is on
//                      there too, and the company is still set per transaction,
//                      so a company placed in the wrong database sees nothing.

export interface RouterBindings {
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
}

export function tenantRouter(bindings: RouterBindings): Database {
  return {
    forTenant(ctx, work, options) {
      const connection = connectionFor(bindings, ctx);
      // One line per transaction, so `npx wrangler tail` (or Observability in
      // the dashboard) shows which database each company reached. The company
      // and tier only: never a query, its values or a connection string.
      console.log(JSON.stringify({ event: "tenant_db", orgId: ctx.orgId, tier: ctx.tier, binding: ctx.databaseBinding ?? "HYPERDRIVE" }));
      return neonDatabase(connection).forTenant(ctx, work, options);
    },
  };
}

// Exported for the unit tests. Throws (fails closed) rather than falling back
// to the shared database: a dedicated company's rows must never be written to
// the shared tables because a binding was missing.
export function connectionFor(bindings: RouterBindings, ctx: TenantScope): string {
  if (ctx.tier === "shared" && ctx.databaseBinding === null) return bindings.HYPERDRIVE.connectionString;
  if (ctx.tier === "dedicated" && ctx.databaseBinding !== null && isDedicatedBinding(ctx.databaseBinding)) {
    const hyperdrive = bindings[ctx.databaseBinding];
    if (hyperdrive !== undefined) return hyperdrive.connectionString;
    throw new Error(`The company's database binding ${ctx.databaseBinding} is not configured on this Worker.`);
  }
  throw new Error("The tenant context names no valid database placement.");
}

function isDedicatedBinding(value: string): value is DedicatedBinding {
  return (DEDICATED_BINDINGS as readonly string[]).includes(value);
}

// Where a company's data lives, from the tenants catalog in the SHARED
// database (db/migrations/0008). No row means the default, shared tier.
//
// Cached in Workers KV under org:<orgId>:tenant for 60 seconds (KV's minimum),
// so most requests skip this round trip. A tier change moves the company's
// data too and is done with writes paused (TENANCY.md), so the cache never
// routes anyone to the wrong database in normal running. Membership and role
// are never cached; only placement is.
const PLACEMENT_TTL_SECONDS = 60;

export async function placementOf(orgId: string, bindings: RouterBindings & { CACHE: KVNamespace } = env): Promise<TenantPlacement> {
  const key = tenantKey({ orgId }, "tenant");
  // The cache is only a shortcut: if KV fails, ask Neon (the source of truth)
  // instead of refusing the request.
  const cached = await bindings.CACHE.get<TenantPlacement>(key, "json").catch(() => null);
  if (cached !== null && isPlacement(cached)) return cached;

  // Read as the connector, in a read-only transaction for this company:
  // row-level security on tenants lets it see its own row and nothing else.
  const rows = await neonDatabase(bindings.HYPERDRIVE.connectionString).forTenant({ orgId, ...SHARED_PLACEMENT }, (query) =>
    query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]),
  );
  const row = rows[0];
  const placement: TenantPlacement =
    row === undefined ? SHARED_PLACEMENT : { tier: row.tier as TenantPlacement["tier"], databaseBinding: row.database_binding as DedicatedBinding | null };
  if (!isPlacement(placement)) throw new Error("The tenants table holds an invalid placement for this company.");

  // A failed cache write costs one extra lookup next time, never this request.
  await bindings.CACHE.put(key, JSON.stringify(placement), { expirationTtl: PLACEMENT_TTL_SECONDS }).catch(() => {});
  return placement;
}

function isPlacement(value: TenantPlacement): boolean {
  if (value.tier === "shared") return value.databaseBinding === null;
  return value.tier === "dedicated" && value.databaseBinding !== null && isDedicatedBinding(value.databaseBinding);
}
