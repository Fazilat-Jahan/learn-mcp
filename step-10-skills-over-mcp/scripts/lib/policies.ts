// Reads a company's policy documents from policies/<set>/*.md and stores them
// as passages, the same way add_policy_document does in the Worker (the same
// splitter and the same SQL).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Client } from "pg";
import { type Passage, splitPolicyDocument, textToEmbed } from "../../src/search/passages.ts";
import { toVectorLiteral } from "../../src/search/similarity.ts";
import { DELETE_PASSAGES_SQL, INSERT_PASSAGES_SQL, UPSERT_DOCUMENT_SQL } from "../../src/search/sql.ts";
import type { ScriptEmbedder } from "./embedders.ts";

export const POLICIES_DIR = path.resolve(import.meta.dirname, "..", "..", "policies");

export interface PolicyFile {
  // The file name without .md: "discounts", "credit-terms". Citations use it.
  documentId: string;
  title: string;
  passages: Passage[];
}

export async function policySets(): Promise<string[]> {
  return (await readdir(POLICIES_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

export async function readPolicySet(set: string): Promise<PolicyFile[]> {
  const sets = await policySets();
  if (!sets.includes(set)) throw new Error(`No policy set "${set}". Choose one of: ${sets.join(", ")}.`);
  const dir = path.join(POLICIES_DIR, set);
  const files = (await readdir(dir)).filter((f) => /^[a-z0-9][a-z0-9-]*\.md$/.test(f)).sort();
  return Promise.all(
    files.map(async (file) => {
      const split = splitPolicyDocument(await readFile(path.join(dir, file), "utf8"));
      if ("error" in split) throw new Error(`${set}/${file}: ${split.error}`);
      return { documentId: file.slice(0, -".md".length), ...split };
    }),
  );
}

// Embeds a document's passages, then replaces the stored version in ONE
// transaction with the company set, so the forced row-level security policy
// checks every row written. Embedding happens first, outside the transaction:
// a slow network call must not hold a transaction open.
export async function storePolicyDocument(
  client: Client,
  orgId: string,
  doc: PolicyFile,
  embedder: ScriptEmbedder,
  updatedBy: string,
): Promise<number> {
  const vectors = await embedder.embed(doc.passages.map((p) => textToEmbed(doc.title, p)));
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const version = (await client.query<{ version: number }>(UPSERT_DOCUMENT_SQL, [orgId, doc.documentId, doc.title, updatedBy])).rows[0]!.version;
    await client.query(DELETE_PASSAGES_SQL, [orgId, doc.documentId]);
    await client.query(INSERT_PASSAGES_SQL, [
      orgId,
      doc.documentId,
      embedder.model,
      doc.passages.map((p) => p.line),
      doc.passages.map((p) => p.content),
      vectors.map(toVectorLiteral),
    ]);
    await client.query("COMMIT");
    return version;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
