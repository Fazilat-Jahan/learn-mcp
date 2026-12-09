// Loads a company's sales policies as passages with embeddings, and embeds
// the descriptions of its products, in the company's own database.
//
//   npm run embed -- --org=<organization ID> --policies=al-noor               # dev-08 branch
//   npm run embed -- --org=<organization ID> --policies=crescent --db=step08  # deployed branch
//   npm run embed -- --org=org_demo_stockroom --db=step08 --database=shared       # demo products,
//   npm run embed -- --org=org_demo_stockroom --db=step08 --database=enterprise   # in each database
//
//   --policies=<set>      a folder in policies/ (al-noor, crescent); leave it
//                         out to embed products only
//   --embedder=test       the offline test embedder instead of bge-m3
//
// Embed the demo company's products first, in every tenant database (the
// last two lines above): new companies copy them, embeddings included, from
// copy_demo_company. --database= picks the database by hand; without it, the
// company's tier decides.
//
// The company's tier decides the database: the script reads the tenants
// catalog (as the tenant router does) and writes a dedicated company's
// passages to its own database, never to the shared one. Runs as the owner,
// with the company set per transaction, like npm run db:seed. Safe to run
// again: each document replaces its previous version, and products already
// embedded by this model are skipped.
import pg from "pg";
import { embedderFromArgs } from "./lib/embedders.ts";
import { connectionString, type DatabaseName, databaseFromArgs, describeTarget, type TenantDatabase, tenantDatabaseFromArgs } from "./lib/env.ts";
import { readPolicySet, storePolicyDocument } from "./lib/policies.ts";
import { embedProducts } from "./lib/products.ts";
import { run } from "./lib/run.ts";

run(async () => {
  const name = databaseFromArgs(process.argv);
  const orgId = process.argv.find((a) => a.startsWith("--org="))?.slice("--org=".length) ?? "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) {
    throw new Error("Pass the company with --org=<organization ID> (letters, digits, - and _ only).");
  }
  const set = process.argv.find((a) => a.startsWith("--policies="))?.slice("--policies=".length);
  // Read and split the documents BEFORE spending anything on embeddings, so a
  // malformed file fails at once.
  const documents = set === undefined ? [] : await readPolicySet(set);
  const embedder = embedderFromArgs(process.argv);

  // --database=shared|enterprise overrides the catalogue: needed only for the
  // demo company, which exists in every tenant database.
  const database = process.argv.some((a) => a.startsWith("--database=")) ? tenantDatabaseFromArgs(process.argv) : await databaseFor(name, orgId);
  const url = connectionString(name, database);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    console.log(`Company ${orgId} on ${describeTarget(name, url)}, embedding with ${embedder.model}`);
    for (const doc of documents) {
      const version = await storePolicyDocument(client, orgId, doc, embedder, "npm run embed");
      console.log(`  ${set}/${doc.documentId}.md -> "${doc.title}": ${doc.passages.length} passages (version ${version})`);
    }
    const products = await embedProducts(client, orgId, embedder);
    console.log(`  products: ${products} description(s) embedded${products === 0 ? " (none missing for this model)" : ""}`);
  } finally {
    await client.end();
  }
});

// Which database holds the company: the tenants catalog in the shared
// database says, exactly as the Worker's tenant router reads it.
async function databaseFor(name: DatabaseName, orgId: string): Promise<TenantDatabase> {
  const client = new pg.Client({ connectionString: connectionString(name, "shared") });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const row = (await client.query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0];
    await client.query("COMMIT");
    if (row === undefined || row.tier === "shared") return "shared";
    if (row.database_binding === "HYPERDRIVE_ENTERPRISE") return "enterprise";
    throw new Error(`The tenants table places ${orgId} on ${row.database_binding}, which this script doesn't know.`);
  } finally {
    await client.end();
  }
}
