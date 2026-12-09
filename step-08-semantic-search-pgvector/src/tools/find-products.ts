import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import type { Embedder } from "../search/embed";
import { thresholdFor, toVectorLiteral } from "../search/similarity";
import { FIND_PRODUCTS_SQL, productCodesIn } from "../search/sql";
import { databaseError, embeddingError, quoted } from "./shared";

// Finds the company's products by what they are FOR, from the meaning of
// their descriptions ("something for making roti" -> Chakki Atta 10kg), and
// by words, for product codes and names ("SR-1003", "basmati rice"), merged
// into one list (src/search/sql.ts explains the merge and why both are
// needed). Same rules as search_sales_policy: the company from the verified
// token, one read-only transaction, a threshold for meaning, and an honest
// "nothing close enough".

const MAX_RESULTS = 10;

const inputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2, "query must be at least 2 characters.")
    .max(200, "query must be at most 200 characters.")
    .describe("What the customer needs in plain words ('something to wash clothes'), a product name ('basmati rice'), or a product code ('SR-1003')."),
  limit: z
    .number({ error: `limit must be a whole number from 1 to ${MAX_RESULTS}.` })
    .int(`limit must be a whole number from 1 to ${MAX_RESULTS}.`)
    .min(1, `limit must be a whole number from 1 to ${MAX_RESULTS}.`)
    .max(MAX_RESULTS, `limit must be a whole number from 1 to ${MAX_RESULTS}.`)
    .default(5)
    .describe(`How many products at most, 1 to ${MAX_RESULTS}. Default 5.`),
});

const productSchema = z.object({
  sku: z.string().nullable().describe("The product code, e.g. 'SR-1003'."),
  name: z.string(),
  category: z.string(),
  list_price: z.number().describe("Today's list price."),
  description: z.string().nullable(),
  similarity: z.number().nullable().describe("How close in meaning to the query, from 0 to 1; null if it matched by words only."),
  matched_by: z.array(z.enum(["words", "meaning"])).describe("Which search found it: its code or name (words), its description (meaning), or both."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when no product is close enough: say the catalogue has nothing that fits."),
  products: z.array(productSchema).describe("Nearest first. Empty when abstained."),
  threshold: z.number(),
  model: z.string(),
});

type Product = z.infer<typeof productSchema>;
// The fused rank score orders the rows; it means nothing on its own, so it
// isn't shown to the model.
type ProductRow = Product & { score: number };

export function registerFindProducts(server: McpServer, db: Database, embedder: Embedder, ctx: TenantContext): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find products in your company's catalogue by what they are for ('something for making roti', 'what do we sell for washing clothes?'), by name ('basmati rice') or by product code ('SR-1003'). Returns the best matches with code, name, category, list price and description, and whether each matched by words (code or name) or by meaning (description). Mention products by their exact name and code; if abstained is true, say the catalogue has nothing that fits rather than suggest an unrelated product. For a product's sales, use get_sales_summary or list_orders. It reads only.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query: text, limit }) => {
      let vector: number[];
      try {
        [vector] = (await embedder.embed([text])) as [number[]];
      } catch (error) {
        return embeddingError("search the products", error);
      }
      const threshold = thresholdFor(embedder.model, "product");
      let rows: ProductRow[];
      try {
        rows = await db.forTenant(ctx, (query) =>
          query<ProductRow>(FIND_PRODUCTS_SQL, [ctx.orgId, toVectorLiteral(vector), embedder.model, threshold, limit, productCodesIn(text), text]),
        );
      } catch (error) {
        return databaseError("search the products", error);
      }
      // The SQL already applied the threshold to the meaning list; a match by
      // code or name stands on its own.
      const products: Product[] = rows.map(({ score: _score, ...product }) => product);
      const structuredContent = { abstained: products.length === 0, products, threshold, model: embedder.model };
      if (products.length === 0) {
        return {
          content: [{ type: "text", text: `Abstained: no product in your company's catalogue is close enough to ${quoted(text)}. Say the catalogue has nothing that fits.` }],
          structuredContent,
        };
      }
      const lines = products.map(
        (p) =>
          `- ${quoted(p.name)}${p.sku === null ? "" : ` [${p.sku}]`} (${quoted(p.category)}, list price ${p.list_price}, matched by ${p.matched_by.join(" and ")}${p.similarity === null ? "" : `, similarity ${p.similarity.toFixed(2)}`}): ${p.description === null ? "no description" : quoted(p.description)}`,
      );
      return {
        content: [{ type: "text", text: [`${products.length} product(s) for ${quoted(text)}, best match first:`, ...lines].join("\n") }],
        structuredContent,
      };
    },
  );
}
