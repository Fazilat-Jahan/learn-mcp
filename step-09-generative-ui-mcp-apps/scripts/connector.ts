// Sets the password of stockroom_connector (the Worker's least-privilege role)
// on one branch, then signs in as it to prove the password works and the role
// can't bypass row-level security.
//
//   npm run db:connector                   # the dev-09 branch
//   npm run db:connector -- --db=step09    # the step-09 branch behind Hyperdrive
//   npm run db:connector -- --db=test      # the test branch (the tests also do this)
//
// Run it after `npm run db:migrate` (migration 0006 creates the role). The
// password comes from CONNECTOR_PASSWORD_<BRANCH> in .dev.vars and is never
// printed.
import pg from "pg";
import { setConnectorPassword } from "./lib/connector.ts";
import { connectionString, connectorConnectionString, connectorPassword, databaseFromArgs, describeTarget } from "./lib/env.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const ownerUrl = connectionString(name);

  const owner = new pg.Client({ connectionString: ownerUrl });
  owner.on("error", (error) => console.error("Postgres connection error:", error.message));
  await owner.connect();
  try {
    await setConnectorPassword(owner, connectorPassword(name));
  } finally {
    await owner.end();
  }
  console.log(`Set the stockroom_connector password on ${describeTarget(name, ownerUrl)}.`);

  // Sign in as the connector, exactly as Hyperdrive will (direct host). Neon
  // applies a new password through its control plane, so the first attempt
  // right after setting it can fail; try a few times before giving up.
  const connector = await signIn(connectorConnectionString(name));
  try {
    const { rows } = await connector.query<{ who: string; bypass: boolean; superuser: boolean }>(
      "SELECT current_user AS who, rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
    );
    const row = rows[0];
    if (row === undefined || row.bypass || row.superuser) {
      throw new Error("stockroom_connector can bypass row-level security. Do not use it until this is fixed.");
    }
    console.log(`Signed in as ${row.who}: rolbypassrls = false, rolsuper = false.`);
  } finally {
    await connector.end();
  }
});

async function signIn(connectionString: string, attempts = 5): Promise<pg.Client> {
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
