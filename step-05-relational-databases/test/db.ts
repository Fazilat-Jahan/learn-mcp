import { env } from "cloudflare:workers";
import { Client } from "pg";

// Direct access to the test database, for setting up data and checking the
// schema. The tools never use this: they go through src/db/client.ts.

export const DEMO_ORG = "org_demo_stockroom";

export async function withTestDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Copies the demo company's sales into a company, as `npm run db:seed` does.
export async function seedCompany(orgId: string): Promise<number> {
  return withTestDb(async (client) => {
    const result = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
    return result.rows[0]?.copied ?? 0;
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
