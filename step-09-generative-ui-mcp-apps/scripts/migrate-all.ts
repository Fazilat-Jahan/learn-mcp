// Applies the numbered migrations in db/migrations/ to EVERY tenant database
// on one branch: the shared database (shared tables and the tenants catalog)
// and each dedicated database. The same files, in the same order, everywhere,
// so a tool's SQL works whichever database the tenant router picks.
//
//   npm run db:migrate:all                   # the dev-09 branch
//   npm run db:migrate:all -- --db=step09    # the step-09 branch the Worker uses
//
// A dedicated database that doesn't exist yet is created first (CREATE
// DATABASE, as the owner). It stops at the first database that fails, so you
// can fix it and run again: applied migrations are skipped. Prints hosts and
// database names, never a connection string.
import pg from "pg";
import { connectionString, DEDICATED_DATABASE_NAME, databaseFromArgs, describeTarget, TENANT_DATABASES } from "./lib/env.ts";
import { applyMigrations } from "./lib/migrations.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  await ensureDatabase(connectionString(name, "shared"), DEDICATED_DATABASE_NAME);

  for (const database of TENANT_DATABASES) {
    const url = connectionString(name, database);
    const client = new pg.Client({ connectionString: url });
    client.on("error", (error) => console.error("Postgres connection error:", error.message));
    await client.connect();
    try {
      console.log(`Migrating ${describeTarget(name, url)}`);
      const applied = await applyMigrations(client);
      console.log(applied.length === 0 ? "  up to date" : `  applied ${applied.length} migration(s)`);
    } finally {
      await client.end();
    }
  }
});

// Creates a database on the branch if it is missing. CREATE DATABASE can't run
// in a transaction or take a parameter, so the name is a fixed constant here.
export async function ensureDatabase(sharedUrl: string, database: string): Promise<void> {
  const client = new pg.Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (rowCount === 0) {
      await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
      console.log(`Created database ${database}.`);
    }
  } finally {
    await client.end();
  }
}
