import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import type { Embedder } from "../search/embed";
import { LIMITS, splitPolicyDocument, textToEmbed } from "../search/passages";
import { toVectorLiteral } from "../search/similarity";
import { DELETE_PASSAGES_SQL, INSERT_PASSAGES_SQL, UPSERT_DOCUMENT_SQL } from "../search/sql";
import { adminOnly, databaseError, embeddingError, quoted } from "./shared";

// Lets a company admin add a policy document, or replace one, so
// search_sales_policy can find and cite its rules.
//
//   1. Refuse members (the role was read from the member table on THIS request).
//   2. Split the document into one passage per numbered rule, with its line.
//   3. Embed every passage through the Worker's AI binding, BEFORE opening a
//      transaction, so a slow model call never holds one open.
//   4. In ONE transaction for the company from the verified token: create or
//      bump the document, delete the old version's passages, insert the new
//      ones. A search sees the old version or the new one, never a mix; a
//      failure keeps the old version whole.

const inputSchema = z.strictObject({
  document_id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "document_id must be lower-case letters, digits and hyphens, up to 64 characters, e.g. 'discounts' or 'credit-terms'.")
    .describe("A short, stable name for the document, used in citations: 'discounts', 'returns', 'credit-terms'. Using an existing name REPLACES that document."),
  text: z
    .string()
    .min(1, "text is empty.")
    .max(LIMITS.maxCharacters, `text must be at most ${LIMITS.maxCharacters} characters; split a longer policy into several documents.`)
    .describe(
      'The whole document as plain text or Markdown. Line 1 is the title, written "# Title"; each rule is on its own line, numbered "1. ", "2. " and so on. Other lines are kept for reading but not searched.',
    ),
});

const outputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  version: z.number().int().describe("1 for a new document; higher when it replaced an earlier version."),
  replaced: z.boolean(),
  passages: z.number().int().describe("How many rules were stored as searchable passages."),
  lines: z.array(z.number().int()).describe("The line of each rule, for citations."),
  model: z.string(),
});

export function registerAddPolicyDocument(server: McpServer, db: Database, embedder: Embedder, ctx: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admins only. Add one of your company's sales policy documents, or replace an existing one with the same document_id, so search_sales_policy can find and cite its rules. The document's first line is its title (\"# Discounts\") and each rule is a numbered line (\"1. ...\"); each rule becomes one searchable passage with its line number. Replacing removes every rule of the previous version. Confirm with the user before replacing a document they didn't ask to change. Members get a refusal.",
      inputSchema,
      outputSchema,
      // Not read-only (it writes), destructive (replacing deletes the previous
      // version's rules), idempotent (the same text twice leaves the same
      // rules; only the version number moves), and closed-world (it touches
      // only this company's own data).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id, text }) => {
      const refused = adminOnly(ctx, "add or replace policy documents");
      if (refused !== null) return refused;

      const split = splitPolicyDocument(text);
      if ("error" in split) {
        return { isError: true, content: [{ type: "text" as const, text: `The document wasn't saved: ${split.error}` }] };
      }

      let vectors: number[][];
      try {
        vectors = await embedder.embed(split.passages.map((p) => textToEmbed(split.title, p)));
      } catch (error) {
        return embeddingError("embed the document (it was not saved)", error);
      }

      let version: number;
      try {
        version = await db.forTenant(
          ctx,
          async (query) => {
            const [row] = await query<{ version: number }>(UPSERT_DOCUMENT_SQL, [ctx.orgId, document_id, split.title, ctx.userId]);
            await query(DELETE_PASSAGES_SQL, [ctx.orgId, document_id]);
            await query(INSERT_PASSAGES_SQL, [
              ctx.orgId,
              document_id,
              embedder.model,
              split.passages.map((p) => p.line),
              split.passages.map((p) => p.content),
              vectors.map(toVectorLiteral),
            ]);
            return row!.version;
          },
          { readOnly: false },
        );
      } catch (error) {
        return databaseError("save the policy document", error, { writes: true });
      }

      const lines = split.passages.map((p) => p.line);
      const replaced = version > 1;
      return {
        content: [
          {
            type: "text",
            text: `${replaced ? "Replaced" : "Added"} ${quoted(split.title)} (document_id ${document_id}, version ${version}): ${split.passages.length} rules are now searchable, on lines ${lines.join(", ")}.`,
          },
        ],
        structuredContent: { document_id, title: split.title, version, replaced, passages: split.passages.length, lines, model: embedder.model },
      };
    },
  );
}
