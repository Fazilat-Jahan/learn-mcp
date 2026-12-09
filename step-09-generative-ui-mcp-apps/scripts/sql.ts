// Runs one SQL file and prints each statement's result as a table, so you can
// predict a result, run it, and compare.
//
//   npm run db:sql -- db/queries/anomalies.sql            # the dev branch
//   npm run db:sql -- db/queries/anomalies.sql --db=test
//
// For the dev branch only by default. A file that changes data should wrap its
// changes in BEGIN ... ROLLBACK, as db/queries/anomalies.sql does.
import { readFile } from "node:fs/promises";
import pg from "pg";
import { connectionString, databaseFromArgs, describeTarget } from "./lib/env.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (file === undefined) throw new Error("Pass the SQL file to run, for example db/queries/anomalies.sql.");

  const name = databaseFromArgs(process.argv);
  const url = connectionString(name);
  const sql = await readFile(file, "utf8");
  // Show a Postgres DATE as it is stored ("2026-06-11"). By default pg turns it
  // into a JavaScript Date at local midnight, which prints as the day before in
  // any time zone east of UTC.
  pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  // Print -- comments that start with "--!" as headings, so the output reads in
  // the same order as the file.
  const headings = sql
    .split("\n")
    .filter((line) => line.startsWith("--!"))
    .map((line) => line.slice(3).trim());

  await client.connect();
  try {
    console.log(`Running ${file} on ${describeTarget(name, url)}\n`);
    // Without parameters, pg sends the whole file at once and returns one result
    // per statement.
    const raw = (await client.query(sql)) as pg.QueryResult | pg.QueryResult[];
    const results = Array.isArray(raw) ? raw : [raw];
    let heading = 0;
    for (const result of results) {
      if (result.command === "SELECT") {
        const title = headings[heading++];
        if (title !== undefined) console.log(`\n== ${title}`);
        console.table(result.rows);
      } else if (result.command !== "BEGIN" && result.command !== "ROLLBACK") {
        console.log(`${result.command}: ${result.rowCount ?? 0} row(s)`);
      }
    }
  } finally {
    await client.end();
  }
});
