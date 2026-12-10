// Should find_products search by words as well as by meaning? This answers it
// with evals/products.json (book lesson 19.14):
//
//   npm run eval:products                      # bge-m3 (needs WORKERS_AI_API_TOKEN)
//   npm run eval:products -- --embedder=test   # the offline test embedder
//
// It scores three ways of searching the sample catalogue, in memory, the same
// way the SQL in src/search/sql.ts does:
//   meaning  description embeddings, at or above the product threshold;
//   words    a product code named in the query, or every word of the query
//            in the product's name (like plainto_tsquery with 'simple');
//   hybrid   both lists merged by reciprocal rank fusion: what find_products does.
// A question passes when its product is in the top three, or, for something
// the catalogue doesn't sell, when nothing comes back. Prints scores only.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { cosineSimilarity, thresholdFor } from "../src/search/similarity.ts";
import { productCodesIn, productText } from "../src/search/sql.ts";
import { embedderFromArgs } from "./lib/embedders.ts";
import { run } from "./lib/run.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RRF_K = 60;

interface Product {
  name: string;
  description: string;
  sku: string;
}
interface ProductQuestion {
  id: string;
  query: string;
  expect: string;
}

// The sample catalogue, read from the migrations that write it (0010 the
// descriptions, 0011 the codes), so this eval can never drift from them.
async function catalogue(): Promise<Product[]> {
  const pairs = async (file: string) =>
    new Map([...(await readFile(path.join(ROOT, "db", "migrations", file), "utf8")).matchAll(/\('([^']+)',\s+'([^']+)'\)/g)].map((m) => [m[1]!, m[2]!]));
  const descriptions = await pairs("0010_policy_passages.sql");
  const codes = await pairs("0011_product_codes.sql");
  return [...descriptions].map(([name, description]) => ({ name, description, sku: codes.get(name) ?? "" }));
}

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

run(async () => {
  const { questions } = JSON.parse(await readFile(path.join(ROOT, "evals", "products.json"), "utf8")) as { questions: ProductQuestion[] };
  const products = await catalogue();
  const embedder = embedderFromArgs(process.argv);
  const threshold = thresholdFor(embedder.model, "product");
  const productVectors = await embedder.embed(products.map((p) => productText(p.name, p.description)));
  const queryVectors = await embedder.embed(questions.map((q) => q.query));

  const ways = {
    meaning: (i: number) =>
      products
        .map((p, j) => ({ name: p.name, similarity: cosineSimilarity(queryVectors[i]!, productVectors[j]!) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 5)
        .filter((r) => r.similarity >= threshold)
        .map((r) => r.name),
    words: (i: number) => {
      const codes = productCodesIn(questions[i]!.query);
      const asked = words(questions[i]!.query);
      return products.filter((p) => codes.includes(p.sku) || (asked.length > 0 && asked.every((w) => words(p.name).includes(w)))).map((p) => p.name);
    },
    hybrid: (i: number) => {
      const scores = new Map<string, number>();
      for (const list of [ways.meaning(i), ways.words(i)]) {
        list.forEach((name, place) => scores.set(name, (scores.get(name) ?? 0) + 1 / (RRF_K + place + 1)));
      }
      return [...scores].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    },
  };

  console.log(`Product search: ${embedder.model}, threshold ${threshold}\n`);
  console.log(`id   ${"query".padEnd(40)} meaning  words  hybrid`);
  const totals = { meaning: 0, words: 0, hybrid: 0 };
  questions.forEach((q, i) => {
    const marks = (Object.keys(ways) as (keyof typeof ways)[]).map((way) => {
      const got = ways[way](i);
      const pass = q.expect === "abstain" ? got.length === 0 : got.slice(0, 3).includes(q.expect);
      if (pass) totals[way]++;
      return (pass ? "pass" : "FAIL").padEnd(way === "meaning" ? 9 : 7);
    });
    console.log(`${q.id.padEnd(4)} ${q.query.padEnd(40)} ${marks.join("")}`);
  });
  console.log(`\nout of ${questions.length}: meaning ${totals.meaning}, words ${totals.words}, hybrid ${totals.hybrid}`);
});
