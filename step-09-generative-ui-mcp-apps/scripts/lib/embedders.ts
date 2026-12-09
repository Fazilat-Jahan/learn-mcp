// Embedders for the Node.js scripts (npm run embed, npm run eval:retrieval).
//
// The Worker embeds through its AI binding, which needs no key. A script on
// your machine has no binding, so it calls the same model over Workers AI's
// REST API with an API token. The token lives in the git-ignored .dev.vars as
// WORKERS_AI_API_TOKEN: a name Wrangler never reads, because Wrangler would
// use a CLOUDFLARE_API_TOKEN it finds for deploys too. It is sent only in the
// Authorization header to api.cloudflare.com and never printed.
import { LEXICON_MODEL, lexiconEmbedding } from "../../src/search/lexicon-embedder.ts";
import { BGE_M3, checkVectors } from "../../src/search/similarity.ts";
import { readDevVars } from "./env.ts";

export interface ScriptEmbedder {
  readonly model: string;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export type EmbedderName = "bge-m3" | "test";

// Reads --embedder=bge-m3|test; bge-m3 by default.
export function embedderFromArgs(argv: string[]): ScriptEmbedder {
  const value = argv.find((a) => a.startsWith("--embedder="))?.slice("--embedder=".length) ?? "bge-m3";
  if (value === "test") return testEmbedder;
  if (value === "bge-m3") return workersAiRestEmbedder();
  throw new Error("--embedder must be bge-m3 (the real model) or test (the offline test embedder).");
}

export const testEmbedder: ScriptEmbedder = {
  model: LEXICON_MODEL,
  async embed(texts) {
    return checkVectors(texts.map(lexiconEmbedding), texts.length, LEXICON_MODEL);
  },
};

const BATCH = 20;

export function workersAiRestEmbedder(): ScriptEmbedder {
  const vars = { ...readDevVars(), ...process.env };
  const token = vars.WORKERS_AI_API_TOKEN?.trim();
  const account = vars.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || token.startsWith("replace-with")) {
    throw new Error("WORKERS_AI_API_TOKEN is not set. Add a Cloudflare API token with Workers AI permissions to .dev.vars.");
  }
  if (!account || !/^[0-9a-f]{32}$/.test(account)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID is not set in .dev.vars (find it with: npx wrangler whoami).");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => ({}))) as {
          success?: boolean;
          result?: { data?: unknown };
          errors?: { message?: string }[];
        };
        if (!response.ok || body.success === false) {
          // Cloudflare's error messages never contain the token.
          const reason = body.errors?.map((e) => e.message).join("; ") || response.statusText;
          throw new Error(`Workers AI refused the embedding request (HTTP ${response.status}): ${reason}`);
        }
        vectors.push(...checkVectors(body.result?.data, batch.length, BGE_M3));
      }
      return vectors;
    },
  };
}
