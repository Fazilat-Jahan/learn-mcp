// Embeds product descriptions for one company: every product with a
// description that this model hasn't embedded yet. Used by npm run embed and
// by the test setup (with the test embedder), so both store them the same way.
import type pg from "pg";
import { productText, PRODUCTS_TO_EMBED_SQL, SET_PRODUCT_EMBEDDING_SQL } from "../../src/search/sql.ts";
import { toVectorLiteral } from "../../src/search/similarity.ts";
import type { ScriptEmbedder } from "./embedders.ts";

// Two short transactions with the company set, and the model call between
// them, so no transaction stays open while the network is busy.
export async function embedProducts(client: pg.Client, orgId: string, embedder: ScriptEmbedder): Promise<number> {
  const rows = await inCompany(client, orgId, async () =>
    (await client.query<{ product_id: number; name: string; description: string }>(PRODUCTS_TO_EMBED_SQL, [orgId, embedder.model])).rows,
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => productText(r.name, r.description)));
  await inCompany(client, orgId, async () => {
    for (const [i, row] of rows.entries()) {
      await client.query(SET_PRODUCT_EMBEDDING_SQL, [orgId, row.product_id, toVectorLiteral(vectors[i]!), embedder.model]);
    }
  });
  return rows.length;
}

async function inCompany<T>(client: pg.Client, orgId: string, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
