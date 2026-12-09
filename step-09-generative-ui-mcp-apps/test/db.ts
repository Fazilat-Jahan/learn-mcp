import { env } from "cloudflare:workers";
import { Client } from "pg";

// Direct access to the test database, for setting up data and checking the
// schema. The tools never use this: they go through src/db/client.ts and the
// HYPERDRIVE binding.
//
// Two ways in:
//   withTestDb   as the OWNER role, which on Neon has BYPASSRLS: sees every
//                company's rows. For setup and for checking what is stored.
//   asConnector  as stockroom_connector through the HYPERDRIVE binding, the
//                role the Worker uses, with row-level security in force.

export const DEMO_ORG = "org_demo_stockroom";

// Connects a test's own pg client, trying again if the connection drops while
// it is being made. Locally, Wrangler's stand-in for Hyperdrive opens a fresh
// connection to Neon for every client, and now and then one is dropped during
// the handshake ("Connection terminated unexpectedly"). The tools retry that
// in forTenant; the tests' own clients need the same, or the suite is flaky.
export async function connectClient(connectionString: string, attempts = 3): Promise<Client> {
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ connectionString });
    client.on("error", (error) => console.error("Postgres connection error:", error.message));
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

export async function withTestDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = await connectClient(env.OWNER_DATABASE_URL);
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Copies the demo company's sales into a company, as `npm run db:seed` does:
// in one transaction with the company set for it.
export async function seedCompany(orgId: string): Promise<number> {
  return withTestDb(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
      await client.query("COMMIT");
      return result.rows[0]?.copied ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

// Runs `work` in a transaction that is always rolled back, so a test can try
// writes (good and bad) without leaving anything behind.
export async function inRolledBackTransaction(work: (client: Client) => Promise<void>): Promise<void> {
  await withTestDb(async (client) => {
    await client.query("BEGIN");
    try {
      await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// Runs one statement inside a savepoint and reports "ok" or the Postgres error
// code ("23514" CHECK, "23505" UNIQUE, "23503" foreign key, "23502" NOT NULL).
// The savepoint lets the transaction carry on after a failed statement.
export async function attempt(client: Client, sql: string, params: unknown[] = []): Promise<string> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return "ok";
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return (error as { code?: string }).code ?? "unknown";
  }
}

// Runs `work` as stockroom_connector in a transaction that is always rolled
// back, with app.tenant_id set to `orgId` for the transaction (as forTenant
// does), or not set at all when orgId is null.
export async function asConnector(orgId: string | null, work: (client: Client) => Promise<void>): Promise<void> {
  const client = await connectClient(env.HYPERDRIVE.connectionString);
  try {
    await client.query("BEGIN");
    try {
      if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}
