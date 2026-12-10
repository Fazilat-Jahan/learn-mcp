// Copies the demo company's sample sales into YOUR company, so your signed-in
// account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- --org=<your organization ID>                # dev branch
//   npm run db:seed -- --org=<your organization ID> --db=step10    # deployed branch
//   npm run db:seed -- --org=<ID> --db=step10 --database=enterprise   # an enterprise company
//
// Your organization ID is the company you chose when you connected. Find it in
// the step's D1 sign-in database:
//   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"
//
// Safe to run twice: a company that already has data is skipped.
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget, tenantDatabaseFromArgs } from "./lib/env.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) {
    throw new Error("Pass your company with --org=<organization ID> (letters, digits, - and _ only).");
  }

  const url = connectionString(name, tenantDatabaseFromArgs(process.argv));
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  await client.connect();
  try {
    // The same pattern as the Worker's forTenant: one transaction, the company
    // set for that transaction only, as a parameter ($1), never concatenated.
    // Row-level security is FORCED on every business table, so the policies
    // apply to the tables' owner too, and its writes must name the company
    // they are for. (On Neon the owner role also has BYPASSRLS, through
    // neon_superuser, which is what lets copy_demo_company READ the demo
    // company while writing this one. The connector role has neither.)
    await client.query("BEGIN");
    let copied: number;
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
      copied = result.rows[0]?.copied ?? 0;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    console.log(
      copied === 0
        ? `Company ${orgId} on ${describeTarget(name, url)} already has data; nothing copied.`
        : `Copied ${copied} demo orders into company ${orgId} on ${describeTarget(name, url)}.`,
    );
  } finally {
    await client.end();
  }
});
