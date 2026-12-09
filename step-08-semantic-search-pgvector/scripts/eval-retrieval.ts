// Measures retrieval with the fixed question set (evals/retrieval.json).
//
//   npm run eval:retrieval                          # bge-m3, the real model (needs WORKERS_AI_API_TOKEN)
//   npm run eval:retrieval -- --embedder=test       # the offline test embedder: what CI runs
//   npm run eval:retrieval -- --sweep               # also score a range of thresholds, to tune
//   npm run eval:retrieval -- --threshold=0.55      # try one threshold without changing the code
//
// It embeds each company's policies (policies/<set>/*.md, split exactly as
// the Worker splits them) and each question with the chosen embedder, takes
// the three nearest passages OF THAT COMPANY ONLY by cosine similarity (the
// number pgvector computes as 1 - (a <=> b)), cuts them at the threshold the
// Worker uses (src/search/similarity.ts), and scores the result
// (evals/score.ts). It runs in memory, so it needs no database: the same
// question set also runs end to end through the search_sales_policy tool and
// Postgres in test/search/retrieval.test.ts.
//
// Exits with an error if "found in the top three" or "correct abstentions"
// drops below the numbers recorded for this embedder in evals/baseline.json.
// Prints scores and similarities only, never a token.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { score as scoreOutcomes, judge, type Outcome, type QuestionSet, regressions, type Returned, type Score } from "../evals/score.ts";
import { textToEmbed } from "../src/search/passages.ts";
import { cosineSimilarity, thresholdFor } from "../src/search/similarity.ts";
import { embedderFromArgs } from "./lib/embedders.ts";
import { readPolicySet } from "./lib/policies.ts";
import { run } from "./lib/run.ts";

const EVALS = path.resolve(import.meta.dirname, "..", "evals");

interface Candidate {
  document: string;
  line: number;
  vector: number[];
}

run(async () => {
  const set = JSON.parse(await readFile(path.join(EVALS, "retrieval.json"), "utf8")) as QuestionSet;
  const baselines = JSON.parse(await readFile(path.join(EVALS, "baseline.json"), "utf8")) as Record<string, { found: number; abstained: number; threshold: number }>;
  const embedder = embedderFromArgs(process.argv);
  const override = process.argv.find((a) => a.startsWith("--threshold="))?.slice("--threshold=".length);
  const threshold = override === undefined ? thresholdFor(embedder.model, "policy") : Number(override);
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) throw new Error("--threshold must be a number from -1 to 1.");

  // Each company's passages, embedded once.
  const passages = new Map<string, Candidate[]>();
  for (const [company, { policies }] of Object.entries(set.companies)) {
    const docs = await readPolicySet(policies);
    const items = docs.flatMap((doc) => doc.passages.map((p) => ({ document: doc.documentId, line: p.line, text: textToEmbed(doc.title, p) })));
    const vectors = await embedder.embed(items.map((i) => i.text));
    passages.set(company, items.map((item, i) => ({ document: item.document, line: item.line, vector: vectors[i]! })));
  }
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));

  // The three nearest passages per question, before the threshold.
  const ranked = set.questions.map((question, i) => {
    const candidates = passages.get(question.company);
    if (candidates === undefined) throw new Error(`Question ${question.id} names an unknown company ${question.company}.`);
    return candidates
      .map((c): Returned => ({ document: c.document, line: c.line, similarity: cosineSimilarity(questionVectors[i]!, c.vector) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
  });
  const outcomesAt = (cut: number): Outcome[] =>
    set.questions.map((question, i) => {
      const returned = ranked[i]!.filter((r) => r.similarity >= cut);
      return { question, returned, bestSimilarity: ranked[i]![0]?.similarity ?? 0, pass: judge(question, returned) };
    });

  const outcomes = outcomesAt(threshold);
  console.log(`Retrieval eval: ${embedder.model}, threshold ${threshold}\n`);
  for (const o of outcomes) {
    const expected = o.question.expect === "abstain" ? "abstain" : `${o.question.expect.document}:${o.question.expect.line}`;
    const got = o.returned.length === 0 ? "abstained" : o.returned.map((r) => `${r.document}:${r.line} (${r.similarity.toFixed(3)})`).join(", ");
    console.log(`${o.pass ? "PASS" : "FAIL"} ${o.question.id} best ${o.bestSimilarity.toFixed(3)}  expected ${expected}  got ${got}`);
  }
  const result = scoreOutcomes(outcomes);
  console.log(`\nfound in the top three: ${result.found}/${result.answerable}`);
  console.log(`correct abstentions:    ${result.abstained}/${result.offTopic}`);

  if (process.argv.includes("--sweep")) {
    console.log("\nthreshold  found  abstained");
    for (let cut = 0.2; cut <= 0.801; cut += 0.025) {
      const s: Score = scoreOutcomes(outcomesAt(cut));
      console.log(`${cut.toFixed(3)}      ${s.found}/${s.answerable}   ${s.abstained}/${s.offTopic}`);
    }
  }

  if (override !== undefined) {
    console.log("\n(--threshold given: compared with no baseline.)");
    return;
  }
  const problems = regressions(result, baselines[embedder.model]);
  if (problems.length > 0) {
    throw new Error(`Retrieval got worse for ${embedder.model}: ${problems.join("; ")}. Fix the change, or if it is intended, update evals/baseline.json on purpose.`);
  }
  console.log(`\nNo regression against evals/baseline.json for ${embedder.model}.`);
});
