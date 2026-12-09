// How the retrieval question set (evals/retrieval.json) is scored. Shared by
// npm run eval:retrieval (in memory, any embedder) and the end-to-end test
// (through the search_sales_policy tool and Postgres, test embedder), so both
// count the same way. Imports nothing.
//
// Two numbers, as in book lesson 19.16:
//   found      answerable questions whose expected passage is among the
//              passages the search RETURNS (top three, at or above the
//              threshold), out of all answerable questions;
//   abstained  off-topic questions for which the search returned nothing,
//              out of all off-topic questions.
// A threshold set too low lets off-topic questions through (abstained drops);
// set too high, it hides right answers (found drops). The question set shows
// both at once, which is how the threshold is chosen.

export interface Citation {
  document: string;
  line: number;
}

export interface Question {
  id: string;
  company: string;
  question: string;
  expect: Citation | "abstain";
}

export interface QuestionSet {
  companies: Record<string, { policies: string }>;
  questions: Question[];
}

// What a search returned for one question (already cut at the threshold).
export interface Returned {
  document: string;
  line: number;
  similarity: number;
}

export interface Outcome {
  question: Question;
  returned: Returned[];
  // The best similarity seen BEFORE the threshold, for tuning.
  bestSimilarity: number;
  pass: boolean;
}

export interface Score {
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
}

export function judge(question: Question, returned: Returned[]): boolean {
  if (question.expect === "abstain") return returned.length === 0;
  const { document, line } = question.expect;
  return returned.slice(0, 3).some((r) => r.document === document && r.line === line);
}

export function score(outcomes: Outcome[]): Score {
  const answerable = outcomes.filter((o) => o.question.expect !== "abstain");
  const offTopic = outcomes.filter((o) => o.question.expect === "abstain");
  return {
    found: answerable.filter((o) => o.pass).length,
    answerable: answerable.length,
    abstained: offTopic.filter((o) => o.pass).length,
    offTopic: offTopic.length,
  };
}

// The build fails if either number drops below the recorded baseline for
// this embedder (evals/baseline.json).
export function regressions(current: Score, baseline: { found: number; abstained: number } | undefined): string[] {
  if (baseline === undefined) return ["No baseline is recorded for this embedder in evals/baseline.json."];
  const problems: string[] = [];
  if (current.found < baseline.found) problems.push(`found in the top three dropped from ${baseline.found} to ${current.found}`);
  if (current.abstained < baseline.abstained) problems.push(`correct abstentions dropped from ${baseline.abstained} to ${current.abstained}`);
  return problems;
}
