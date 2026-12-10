// Shows where a company's data lives: its row in the tenants catalog (no row
// = shared tier) and how many of its rows each tenant database holds. A
// shared company's rows are all in "shared"; a dedicated company's are all in
// "enterprise". Run it after creating an order in Claude or ChatGPT to see
// which database the order reached.
//
//   npm run tenant:where -- --org=<organization ID> --db=step10
//
// Reads as the owner (which sees every company's rows), so it prints counts
// only, never row contents, and never a connection string.
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget, TENANT_DATABASES } from "./lib/env.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("Pass the company with --org=<organization ID>.");

  for (const database of TENANT_DATABASES) {
    const url = connectionString(name, database);
    const client = new pg.Client({ connectionString: url });
    client.on("error", (error) => console.error("Postgres connection error:", error.message));
    await client.connect();
    try {
      const { rows } = await client.query<Record<string, number | string | null>>(
        `SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM company_settings WHERE org_id = $1) AS settings_rows,
                (SELECT count(*)::int FROM policy_passages WHERE org_id = $1) AS policy_passages,
                (SELECT revision FROM company_playbooks WHERE org_id = $1) AS playbook_revision,
                (SELECT max(order_id) FROM orders WHERE org_id = $1) AS newest_order_id,
                (SELECT tier || coalesce(' -> ' || database_binding, '') FROM tenants WHERE org_id = $1) AS catalog`,
        [orgId],
      );
      const row = rows[0]!;
      console.log(`${database.padEnd(10)} ${describeTarget(name, url)}`);
      if (database === "shared") console.log(`  tenants catalog: ${row.catalog ?? "no row (shared tier)"}`);
      console.log(`  orders ${row.orders}, customers ${row.customers}, settings rows ${row.settings_rows}, newest order id ${row.newest_order_id ?? "-"}`);
      // Step 8's policies and step 10's playbook (the data behind the company-playbook skill).
      console.log(`  policy passages ${row.policy_passages}, playbook ${row.playbook_revision === null ? "none" : `revision ${row.playbook_revision}`}`);
    } finally {
      await client.end();
    }
  }
});
