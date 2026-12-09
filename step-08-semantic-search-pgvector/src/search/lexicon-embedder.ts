// The test embedder: "test-lexicon-v1". NOT a model.
//
// It turns text into 1,024 numbers the same way every time, with no network,
// so unit tests and CI can run search end to end without Cloudflare. It
// proves the WIRING (the company filter, citations, the threshold, abstaining),
// never the quality of search by meaning: that is measured with the real
// model (npm run eval:retrieval -- --embedder=bge-m3).
//
// How: each word is lower-cased, trimmed to a rough stem, mapped through a
// short list of synonyms (so "PO" lands on "purchase order", "refund" on
// "return"), and hashed to one of 1,024 slots. Texts that share words point
// the same way, so their cosine similarity is high; texts with no words in
// common score 0.
//
// This file imports nothing, so the Node.js scripts (which run TypeScript
// directly) and the Worker can both use it.

export const LEXICON_MODEL = "test-lexicon-v1";
const DIMENSIONS = 1024;

// Words too common to say anything about meaning.
const STOPWORDS = new Set(
  "a an and are as at be by can could do does for from give get have how i if in is it its may me might must my no not of on or our should so that the their them then there these this to up us was we what when which who will with would you your".split(
    " ",
  ),
);

// A few words people use for the words the policies use. Kept short on
// purpose: a real model learns millions of these; this only needs the ones the
// tests and the question set rely on.
const SYNONYMS: Record<string, string> = {
  po: "purchase-order",
  refund: "return",
  money: "return",
  back: "return",
  send: "return",
  opened: "open",
  unsealed: "open",
  percent: "discount",
  "%": "discount",
  off: "discount",
  reduction: "discount",
  cheaper: "discount",
  newcomer: "new",
  first: "new",
  pay: "payment",
  paid: "payment",
  invoice: "payment",
  owe: "credit",
  late: "overdue",
  damaged: "damage",
  broken: "damage",
  approve: "approval",
  approver: "approval",
  manager: "approval",
  days: "day",
  cold: "chill",
  frozen: "chill",
};

// FNV-1a: a small, fixed hash, so the same word always lands in the same slot.
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// "returns" -> "return", "approved" -> "approv". Rough, but the same rough
// cut is applied to the question and the passage, which is all that matters.
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\d+)\s*%/g, "$1 %")
    .split(/[^a-z0-9%]+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w))
    .map((w) => SYNONYMS[w] ?? SYNONYMS[stem(w)] ?? stem(w));
}

// One unit-length vector of 1,024 numbers. Text with no meaningful words gets
// one fixed "<empty>" token instead of all zeros: pgvector's cosine distance
// to a zero vector is NaN, which would sort and compare unpredictably.
export function lexiconEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = tokens(text);
  for (const token of words.length > 0 ? words : ["<empty>"]) {
    const h = hash(token);
    // A sign from another bit of the hash spreads collisions out instead of
    // letting two unrelated words always add up.
    vector[h % DIMENSIONS]! += (h >>> 16) & 1 ? 1 : -1;
  }
  const length = Math.hypot(...vector);
  return length === 0 ? vector : vector.map((x) => x / length);
}
