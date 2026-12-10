// Places a company on a tier, in the tenants catalog of the branch's SHARED
// database (db/migrations/0008). Only the owner can write there; the Worker's
// connector role can only read its own company's row.
//
//   npm run tenant:set -- --org=<organization ID> --tier=dedicated --db=step10
//   npm run tenant:set -- --org=<organization ID> --tier=shared --db=step10
//
// Moving a company that already has data is a data migration, not just this
// row: copy its rows to the new database with writes paused, then run this.
// The Worker caches placement in KV for 60 seconds, so allow a minute.
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget } from "./lib/env.ts";
import { run } from "./lib/run.ts";

// The one dedicated binding this Worker has (src/tenant/context.ts allowlist).
const DEDICATED_BINDING = "HYPERDRIVE_ENTERPRISE";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  const tier = process.argv.find((a) => a.startsWith("--tier="))?.slice("--tier=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("Pass the company with --org=<organization ID>.");
  if (tier !== "shared" && tier !== "dedicated") throw new Error("Pass --tier=shared or --tier=dedicated.");

  const url = connectionString(name, "shared");
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    if (tier === "shared") {
      // No row means shared: the default needs no entry.
      await client.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
    } else {
      await client.query(
        `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)
         ON CONFLICT (org_id) DO UPDATE SET tier = excluded.tier, database_binding = excluded.database_binding`,
        [orgId, DEDICATED_BINDING],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
  console.log(`Company ${orgId} is now on the ${tier} tier in ${describeTarget(name, url)}.`);
});
