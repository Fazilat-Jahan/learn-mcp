// Splits a policy document into passages: ONE PASSAGE PER NUMBERED RULE, each
// with the line it is written on, so every search result can cite
// "Discounts, line 6" and a person can check it in seconds (book lesson 19.13).
//
// Why not whole documents, or fixed-size chunks? A whole document's embedding
// is a blur of every rule in it, and its citation points at the first line, not
// at the rule that answers the question (lesson 19.16 measures exactly this
// regression). A fixed-size chunk can cut a rule in half. A policy's numbered
// rules are already the right size: one decision each.
//
// The expected format, as in policies/*/*.md:
//
//   # Discounts                       <- line 1: the title (required)
//   Owner: Sales lead                  <- any other text is kept for people
//                                         to read but is not searched
//   1. A new customer's first order... <- each numbered rule is one passage
//   2. ...
//
// This file imports nothing, so the Node.js scripts and the Worker share it.

export interface Passage {
  // 1-based line in the document, counting the title and blank lines, so it
  // matches what a person sees when they open the file.
  line: number;
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

export const LIMITS = {
  // A policy document of a few pages. Bigger documents belong in a bulk
  // import (step 12), not in one tool call.
  maxCharacters: 20_000,
  maxRules: 60,
  maxRuleCharacters: 2_000,
} as const;

const TITLE = /^#\s+(\S.*)$/;
const RULE = /^\s*\d{1,3}[.)]\s+(\S.*)$/;

// Returns the document, or a plain-language reason it can't be split. The
// reason is written for the model to pass on, so it says what to fix.
export function splitPolicyDocument(text: string): SplitDocument | { error: string } {
  if (text.length > LIMITS.maxCharacters) {
    return { error: `The document is ${text.length} characters; the limit is ${LIMITS.maxCharacters}. Split it into smaller documents (for example one per topic).` };
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = lines[0]?.match(TITLE)?.[1]?.trim();
  if (title === undefined) {
    return { error: 'The first line must be the title, written as "# Title" (for example "# Discounts").' };
  }
  const passages: Passage[] = [];
  lines.forEach((text, index) => {
    const rule = text.match(RULE)?.[1]?.trim();
    if (rule !== undefined) passages.push({ line: index + 1, content: rule });
  });
  if (passages.length === 0) {
    return { error: 'The document has no numbered rules. Write each rule on its own line, starting "1. ", "2. " and so on.' };
  }
  if (passages.length > LIMITS.maxRules) {
    return { error: `The document has ${passages.length} rules; the limit is ${LIMITS.maxRules}. Split it into smaller documents.` };
  }
  const long = passages.find((p) => p.content.length > LIMITS.maxRuleCharacters);
  if (long !== undefined) {
    return { error: `The rule on line ${long.line} is longer than ${LIMITS.maxRuleCharacters} characters. Split it into shorter rules.` };
  }
  return { title, passages };
}

// What gets embedded for a passage: the document's title and the rule. The
// title gives a short rule its topic ("Discounts: ...up to 10%"), so a
// question about discounts finds it even when the rule never says "discount".
// Only the rule itself is stored and shown.
export function textToEmbed(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}
