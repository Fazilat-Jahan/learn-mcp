// Applies the SQL files in db/migrations/ that haven't run yet.
//
//   npm run db:migrate                   # the dev branch (DATABASE_URL)
//   npm run db:migrate -- --db=step10    # the step-10 branch the Worker uses
//   npm run db:migrate -- --only=0001    # stop after this one (for teaching)
//   npm run db:migrate -- --database=enterprise   # the dedicated database
//   npm run db:migrate:all -- --db=step10         # every tenant database (scripts/migrate-all.ts)
//
// Runs in Node.js (not the Worker), reading the connection string from the
// environment or .dev.vars. It prints the branch's host, never the string.
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget, tenantDatabaseFromArgs } from "./lib/env.ts";
import { applyMigrations } from "./lib/migrations.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const upTo = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const url = connectionString(name, tenantDatabaseFromArgs(process.argv));
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  await client.connect();
  try {
    console.log(`Migrating ${describeTarget(name, url)}`);
    const applied = await applyMigrations(client, { upTo });
    console.log(applied.length === 0 ? "Nothing to apply: the database is up to date." : `Applied ${applied.length} migration(s).`);
  } finally {
    await client.end();
  }
});
