import { LEXICON_MODEL, lexiconEmbedding } from "./lexicon-embedder";
import { BGE_M3, checkVectors } from "./similarity";

// Turns text into embeddings inside the Worker. Tools call embedderFor(env)
// and never pick a model themselves, so the question and the passages are
// always embedded by the same one.
//
// Why the same model for both: an embedding is only meaningful next to other
// embeddings from the same model. Each model places meanings in its own
// 1,024-dimensional space; a bge-m3 question compared with passages from
// another model (or another version) is comparing coordinates on two
// different maps, and the "nearest" passage is noise with a confident score.
// So every passage row stores the model that embedded it, and searches only
// compare against rows with the current model.

export interface Embedder {
  readonly model: string;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export interface EmbedderEnv {
  AI: Ai;
  // Set to "test" by vitest.config.ts only: the deterministic test embedder,
  // so tests need no network and no Cloudflare login. Never set in
  // wrangler.jsonc, so the deployed Worker always uses bge-m3.
  EMBEDDER?: string;
}

export function embedderFor(env: EmbedderEnv): Embedder {
  return env.EMBEDDER === "test" ? lexiconEmbedder : workersAiEmbedder(env.AI);
}

// bge-m3 takes a batch of texts per call. A small batch keeps each call well
// under the model's input limit even for the longest rules we accept.
const BATCH = 20;

export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const result = (await ai.run(BGE_M3, { text: [...batch] })) as { data?: unknown };
        // Fails loudly unless every vector has 1,024 numbers.
        vectors.push(...checkVectors(result.data, batch.length, BGE_M3));
      }
      return vectors;
    },
  };
}

export const lexiconEmbedder: Embedder = {
  model: LEXICON_MODEL,
  async embed(texts) {
    return checkVectors(texts.map(lexiconEmbedding), texts.length, LEXICON_MODEL);
  },
};
