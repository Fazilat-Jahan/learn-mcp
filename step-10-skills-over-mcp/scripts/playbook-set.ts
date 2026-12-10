// Sets one company's playbook (step 10) from a JSON file in playbooks/, so a
// demo company has targets, product terms and sign-off steps before anyone
// signs in as its admin. In the app, an admin does the same with the
// update_company_playbook tool.
//
//   npm run playbook:set -- --org=<organization ID> --playbook=al-noor --db=step10
//   npm run playbook:set -- --org=<organization ID> --playbook=crescent --db=step10
//
// The company's tier decides the database, as in npm run embed: the script
// reads the tenants catalog (as the Worker's tenant router does), so a
// dedicated company's playbook goes to its own database, never the shared one.
// The file is checked with the SAME schema as the tool, so the playbook a
// script writes could also have been written by an admin, and every save bumps
// the revision, so connected clients see a changed skill.
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { playbookInputSchema, type PlaybookRow, UPSERT_PLAYBOOK_SQL, upsertParams } from "../src/skills/playbook.ts";
import { connectionString, databaseFromArgs, describeTarget } from "./lib/env.ts";
import { run } from "./lib/run.ts";
import { databaseFor } from "./lib/tenant-db.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  const file = process.argv.find((a) => a.startsWith("--playbook="))?.slice("--playbook=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("Pass the company with --org=<organization ID>.");
  if (!/^[a-z0-9-]{1,40}$/.test(file)) throw new Error("Pass a playbook from playbooks/ with --playbook=<name>, e.g. --playbook=al-noor.");

  const raw: unknown = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "playbooks", `${file}.json`), "utf8"));
  const playbook = playbookInputSchema.parse(raw);

  const url = connectionString(name, await databaseFor(name, orgId));
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    // The company set for this transaction, as the Worker's forTenant does.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await client.query<PlaybookRow>(UPSERT_PLAYBOOK_SQL, upsertParams(orgId, playbook, "playbook-set-script"));
    await client.query("COMMIT");
    console.log(`Set playbook "${file}" (revision ${rows[0]?.revision}) for company ${orgId} in ${describeTarget(name, url)}.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
});
