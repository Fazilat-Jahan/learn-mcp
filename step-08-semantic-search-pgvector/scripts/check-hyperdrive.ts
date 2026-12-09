// Checks the deployed Hyperdrive config: the right branch, the connector role,
// and query caching OFF.
//
//   npm run check:hyperdrive
//
// Why caching must be off: Hyperdrive's query cache keys on the SQL text and
// its parameters, not on app.tenant_id, which forTenant sets in an earlier
// statement of the same transaction. Two companies running the identical
// `SELECT ... FROM orders LIMIT 20` would share one cached answer (book lesson
// 19.10). Prints no password: Wrangler's output never contains one.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { run } from "./lib/run.ts";

run(async () => {
  const config = readFileSync(path.resolve(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
  const bindings = [...config.matchAll(/"binding":\s*"(HYPERDRIVE[A-Z_]*)",(?:\s*\/\/[^\n]*)*\s*"id":\s*"([0-9a-f]{32})"/g)];
  if (bindings.length === 0) throw new Error("No Hyperdrive binding with an id in wrangler.jsonc.");
  for (const [, binding, id] of bindings) check(binding!, id!);
});

// Every Hyperdrive config, shared and dedicated, must pass the same checks.
function check(binding: string, id: string): void {
  const output = execFileSync("npx", ["wrangler", "hyperdrive", "get", id], { encoding: "utf8" });
  const json = JSON.parse(output.slice(output.indexOf("{"))) as {
    name: string;
    origin: { host: string; user: string; database: string };
    caching?: { disabled?: boolean };
  };
  console.log(`${binding}: Hyperdrive ${json.name} (${id}) -> ${json.origin.user}@${json.origin.host}/${json.origin.database}`);
  console.log(`Query caching disabled: ${json.caching?.disabled === true}`);
  if (json.caching?.disabled !== true) throw new Error("Query caching is ON. Turn it off: npx wrangler hyperdrive update <id> --caching-disabled");
  if (json.origin.user !== "stockroom_connector") throw new Error(`Hyperdrive signs in as ${json.origin.user}, not stockroom_connector.`);
  if (json.origin.host.includes("-pooler")) throw new Error("Hyperdrive points at Neon's pooler; use the direct host, Hyperdrive is the pool.");
}
