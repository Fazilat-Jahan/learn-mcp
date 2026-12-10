// Shared by the scripts that write one company's rows (embed, playbook:set).
import pg from "pg";
import { connectionString, type DatabaseName, type TenantDatabase } from "./env.ts";

// Which database holds the company: the tenants catalog in the shared
// database says, exactly as the Worker's tenant router reads it.
export async function databaseFor(name: DatabaseName, orgId: string): Promise<TenantDatabase> {
  const client = new pg.Client({ connectionString: connectionString(name, "shared") });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const row = (await client.query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0];
    await client.query("COMMIT");
    if (row === undefined || row.tier === "shared") return "shared";
    if (row.database_binding === "HYPERDRIVE_ENTERPRISE") return "enterprise";
    throw new Error(`The tenants table places ${orgId} on ${row.database_binding}, which this script doesn't know.`);
  } finally {
    await client.end();
  }
}
