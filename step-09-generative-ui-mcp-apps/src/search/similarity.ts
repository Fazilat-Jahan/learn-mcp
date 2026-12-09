// The numbers every search shares: the models, their dimensions, and the
// threshold below which a search abstains. Imports nothing, so the Node.js
// scripts (npm run embed, npm run eval:retrieval) and the Worker share it.

export const BGE_M3 = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

// The lowest similarity a search accepts, per model. Below it, the tool says
// the documents don't cover the question instead of offering the closest
// wrong passage. Each model spreads its scores differently (bge-m3 rarely
// scores two sentences below 0.3; the test embedder scores unrelated text
// near 0), so the threshold belongs to the model, and is tuned with the
// question set (evals/retrieval.json), never guessed.
export const THRESHOLDS: Record<string, { policy: number; product: number }> = {
  // Tuned with evals/retrieval.json (npm run eval:retrieval -- --sweep) on
  // 2026-12-09: every answerable question's best passage scored 0.614 or more,
  // and the off-topic ones 0.421 at most, so any threshold from 0.425 to 0.600
  // scored 10/10 found and 2/2 abstained. 0.52 sits in the middle of that gap,
  // with about 0.1 of room on each side.
  // Products, measured the same day with six need-style queries ("something
  // for making roti") and three the catalogue can't serve ("something for
  // keeping vaccines cold"): the right product ranked first every time with
  // 0.531 to 0.640, the unservable ones peaked at 0.445. 0.49 splits that gap.
  [BGE_M3]: { policy: 0.52, product: 0.49 },
  // The test embedder scores unrelated text at 0 and related text from 0.1.
  "test-lexicon-v1": { policy: 0.3, product: 0.1 },
};

export function thresholdFor(model: string, kind: "policy" | "product"): number {
  const threshold = THRESHOLDS[model]?.[kind];
  if (threshold === undefined) throw new Error(`No similarity threshold is set for the model ${model}.`);
  return threshold;
}

// Cosine similarity, the same number pgvector gives as 1 - (a <=> b):
// 1 = same direction (same meaning), 0 = unrelated, -1 = opposite.
// Used by the in-memory retrieval eval; the Worker lets Postgres compute it.
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// Fails loudly unless every vector has exactly DIMENSIONS finite numbers. A
// wrong length means the wrong model (or a changed one), and comparing
// vectors of different models gives confident nonsense, so nothing is stored
// or searched with it.
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} embeddings for ${expected} texts.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error(`${model} returned an embedding with ${Array.isArray(v) ? v.length : 0} numbers for text ${i + 1}; expected ${DIMENSIONS}.`);
    }
  });
  return vectors as number[][];
}

// pgvector's text form, '[0.1,0.2,...]', sent as a query PARAMETER ($n::vector),
// never pasted into the SQL text.
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
