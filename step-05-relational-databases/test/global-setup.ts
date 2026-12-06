// Runs ONCE before all tests, in Node.js (not in the Workers runtime): rebuilds
// the test database from the migrations, so every run starts from exactly what
// the migrations create, and a wrong SQL statement fails here, not in production.
//
// The test database belongs to the test run (the step-05-test Neon branch).
// It is wiped on every run, so this refuses to touch any database that is also
// named in DATABASE_URL or STEP05_DATABASE_URL.
import pg from "pg";
import { connectionString, readDevVars } from "../scripts/lib/env.ts";
import { applyMigrations } from "../scripts/lib/migrations.ts";

// Neon gives each branch its own endpoint host; the pooled host only adds
// "-pooler". Same endpoint and database name means the same database.
function databaseIdentity(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname.replace("-pooler", "")}/${parsed.pathname.slice(1)}`;
}

export default async function setup(): Promise<void> {
  const testUrl = connectionString("test");
  const vars = { ...readDevVars(), ...process.env };
  for (const other of ["DATABASE_URL", "STEP05_DATABASE_URL"] as const) {
    const otherUrl = vars[other];
    if (otherUrl !== undefined && otherUrl !== "" && databaseIdentity(otherUrl) === databaseIdentity(testUrl)) {
      throw new Error(`TEST_DATABASE_URL points at the same database as ${other}. The tests wipe it, so give them their own branch.`);
    }
  }

  const client = new pg.Client({ connectionString: testUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // Start from nothing: drop everything the migrations made last time.
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await applyMigrations(client, { log: () => {} });
  } finally {
    await client.end();
  }
}
