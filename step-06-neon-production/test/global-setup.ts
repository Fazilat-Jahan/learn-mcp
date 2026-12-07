// Runs ONCE before all tests, in Node.js (not in the Workers runtime): rebuilds
// the test database from the migrations, so every run starts from exactly what
// the migrations create, and a wrong SQL statement fails here, not in production.
//
// The test database belongs to the test run (the step-06-test Neon branch).
// It is wiped on every run, so this refuses to touch any database that is also
// named in DATABASE_URL or STEP06_DATABASE_URL.
import pg from "pg";
import { setConnectorPassword } from "../scripts/lib/connector.ts";
import { connectionString, connectorConnectionString, connectorPassword, readDevVars } from "../scripts/lib/env.ts";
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
  for (const other of ["DATABASE_URL", "STEP06_DATABASE_URL"] as const) {
    const otherUrl = vars[other];
    if (otherUrl !== undefined && otherUrl !== "" && databaseIdentity(otherUrl) === databaseIdentity(testUrl)) {
      throw new Error(`TEST_DATABASE_URL points at the same database as ${other}. The tests wipe it, so give them their own branch.`);
    }
  }

  const client = await connectWithRetry(testUrl);
  try {
    // Start from nothing: drop everything the migrations made last time.
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await applyMigrations(client, { log: () => {} });
    // Migration 0006 creates stockroom_connector without a password (the file
    // is committed); give it the test branch's password from .dev.vars.
    await setConnectorPassword(client, connectorPassword("test"));
  } finally {
    await client.end();
  }
  await waitForConnector();
}

// Connects as the owner, trying a few times: from a flaky network (or while
// the test branch's compute wakes from suspend) the first attempt can time out.
async function connectWithRetry(connectionString: string, attempts = 4): Promise<pg.Client> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString });
    client.on("error", (error) => console.error("Postgres connection error:", error.message));
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

// Neon applies a new password through its control plane, so the first
// sign-in right after setting it can fail. Wait until the connector (the role
// the Worker's HYPERDRIVE binding uses in tests) can sign in.
async function waitForConnector(attempts = 6): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const connector = new pg.Client({ connectionString: connectorConnectionString("test") });
    connector.on("error", () => {});
    try {
      await connector.connect();
      await connector.end();
      return;
    } catch (error) {
      await connector.end().catch(() => {});
      if (attempt >= attempts) throw new Error(`stockroom_connector can't sign in to the test branch: ${(error as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}
