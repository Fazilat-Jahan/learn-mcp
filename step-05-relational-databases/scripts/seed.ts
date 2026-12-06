// Copies the demo company's sample sales into YOUR company, so your signed-in
// account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- --org=<your organization ID>                # dev branch
//   npm run db:seed -- --org=<your organization ID> --db=step05    # deployed branch
//
// Your organization ID is the company you chose when you connected. Find it in
// the step's D1 sign-in database:
//   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
//
// Safe to run twice: a company that already has data is skipped.
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget } from "./lib/env.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) {
    throw new Error("Pass your company with --org=<organization ID> (letters, digits, - and _ only).");
  }

  const url = connectionString(name);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  await client.connect();
  try {
    // A parameter ($1), never string concatenation, even in a script.
    const result = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
    const copied = result.rows[0]?.copied ?? 0;
    console.log(
      copied === 0
        ? `Company ${orgId} on ${describeTarget(name, url)} already has data; nothing copied.`
        : `Copied ${copied} demo orders into company ${orgId} on ${describeTarget(name, url)}.`,
    );
  } finally {
    await client.end();
  }
});
