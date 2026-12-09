import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import baselineJson from "../evals/baseline.json?raw";
import questionSetJson from "../evals/retrieval.json?raw";
import { judge, type Outcome, type QuestionSet, regressions, score } from "../evals/score";
import alNoorCredit from "../policies/al-noor/credit-terms.md?raw";
import alNoorDiscounts from "../policies/al-noor/discounts.md?raw";
import alNoorReturns from "../policies/al-noor/returns.md?raw";
import crescentCredit from "../policies/crescent/credit-terms.md?raw";
import crescentDiscounts from "../policies/crescent/discounts.md?raw";
import crescentReturns from "../policies/crescent/returns.md?raw";
import { checkVectors } from "../src/search/similarity";
import { lexiconEmbedding } from "../src/search/lexicon-embedder";
import { splitPolicyDocument } from "../src/search/passages";
import { connect, type Connection } from "./auth-flow";
import { asConnector, connectClient, seedCompany } from "./db";
import { asUser, callTool, type Fetcher } from "./mcp-client";
import { addMember, asOwner } from "./tenancy/companies";

// Search by meaning (prompts 4 to 7): the passages, the two search tools, the
// admin tool, tenant isolation, and the retrieval question set run end to end
// through the tools and Postgres, all with the deterministic test embedder
// (EMBEDDER=test in vitest.config.ts), so nothing here needs the network.
//
// Three companies, each with its own policies:
//   A  shared tier, the al-noor policies (discounts up to 10%);
//   B  shared tier, the crescent policies (up to 15%): the same tables as A,
//      so only row-level security and the org_id filter keep them apart;
//   D  dedicated tier, one cold-chain document marked D_MARK, in its own
//      database.
// B's and D's product names end with a marker too, so a leak shows up in text.

const B_MARK = "[search-B-only]";
const D_MARK = "[search-D-only]";
const D_COLD_CHAIN = `# Cold chain\nOwner: Warehouse, company D.\n\n1. Vaccines and insulin are kept chilled between 2 and 8 degrees in the cold room ${D_MARK}.\n2. Chilled goods leave the cold room only in an insulated box with ice packs.`;

const POLICIES = {
  a: { discounts: alNoorDiscounts, returns: alNoorReturns, "credit-terms": alNoorCredit },
  b: { discounts: crescentDiscounts, returns: crescentReturns, "credit-terms": crescentCredit },
};

interface PassageOut {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}
interface SearchOut {
  abstained: boolean;
  passages: PassageOut[];
  threshold: number;
  model: string;
  message: string | null;
}
interface ProductsOut {
  abstained: boolean;
  products: { sku: string | null; name: string; similarity: number | null; matched_by: string[] }[];
}
interface AddOut {
  document_id: string;
  version: number;
  replaced: boolean;
  passages: number;
  lines: number[];
}

let a: Connection;
let b: Connection;
let d: Connection;
let asA: Fetcher;
let asB: Fetcher;
let asD: Fetcher;
let asAMember: Fetcher;
let n = 40_000;

const search = async (who: Fetcher, question: string) => (await callTool<SearchOut>(n++, "search_sales_policy", { question }, who)).result!;
const addDoc = async (who: Fetcher, document_id: string, text: string) => (await callTool<AddOut>(n++, "add_policy_document", { document_id, text }, who)).result!;

beforeAll(async () => {
  const tag = crypto.randomUUID().slice(0, 6);
  a = await connect(`search-a-${tag}@example.com`);
  b = await connect(`search-b-${tag}@example.com`);
  d = await connect(`search-d-${tag}@example.com`);
  // D on the dedicated tier BEFORE its first /mcp call, as the cross-tenant suite does.
  await asOwner("shared", async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [d.orgId]);
    await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [d.orgId]);
    await c.query("COMMIT");
  });
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);
  await asOwner("shared", async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    await c.query("UPDATE products SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("COMMIT");
  });
  await asOwner("dedicated", async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [d.orgId]);
    await c.query("SELECT copy_demo_company($1)", [d.orgId]);
    await c.query("UPDATE products SET name = name || ' ' || $2 WHERE org_id = $1", [d.orgId, D_MARK]);
    await c.query("COMMIT");
  });
  const memberFirst = await connect(`search-am-${tag}@example.com`);
  await addMember(a.orgId, memberFirst.userId, "member");
  const aMember = await connect(memberFirst.email, { existingAccount: true, chooseCompany: () => a.orgId });
  asA = asUser(a.token);
  asB = asUser(b.token);
  asD = asUser(d.token);
  asAMember = asUser(aMember.token);

  // Each admin loads their company's policies through the tool itself.
  for (const [who, docs] of [
    [asA, POLICIES.a],
    [asB, POLICIES.b],
  ] as const) {
    for (const [id, text] of Object.entries(docs)) {
      const added = await addDoc(who, id, text);
      expect(added.isError, JSON.stringify(added.content)).toBeFalsy();
    }
  }
  expect((await addDoc(asD, "cold-chain", D_COLD_CHAIN)).isError).toBeFalsy();
}, 300_000);

describe("passages and embeddings", () => {
  it("splits a document into one passage per numbered rule, with the line a person sees", () => {
    const split = splitPolicyDocument(alNoorDiscounts);
    expect("error" in split).toBe(false);
    if ("error" in split) return;
    expect(split.title).toBe("Discounts");
    expect(split.passages.map((p) => p.line)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(split.passages[2]?.content).toBe("No order may get a discount above 10%, whoever approves it.");
  });

  it("refuses documents without a title or without numbered rules, with a reason to pass on", () => {
    expect(splitPolicyDocument("Discounts\n1. A rule.")).toMatchObject({ error: expect.stringContaining("title") });
    expect(splitPolicyDocument("# Discounts\nJust prose, no rules.")).toMatchObject({ error: expect.stringContaining("numbered rules") });
  });

  it("checks every vector has exactly 1,024 numbers, and fails loudly otherwise", () => {
    expect(checkVectors([lexiconEmbedding("returns")], 1, "test")).toHaveLength(1);
    expect(() => checkVectors([[0.1, 0.2]], 1, "test")).toThrow(/2 numbers .* expected 1024/);
    expect(() => checkVectors([], 1, "test")).toThrow(/0 embeddings for 1 texts/);
  });

  it("the test embedder is deterministic: the same text always gives the same numbers", () => {
    expect(lexiconEmbedding("Can I give 12% off?")).toEqual(lexiconEmbedding("Can I give 12% off?"));
    expect(lexiconEmbedding("")).toHaveLength(1024);
  });
});

describe("search_sales_policy", () => {
  it("answers the same question with each company's own rule, cited by document and line", async () => {
    const question = "Can I give a new customer a discount on their first order?";
    const fromA = await search(asA, question);
    const fromB = await search(asB, question);
    expect(fromA.structuredContent?.abstained).toBe(false);
    expect(fromA.structuredContent?.passages[0]).toMatchObject({ document_id: "discounts", title: "Discounts", line: 7 });
    expect(fromA.structuredContent?.passages[0]?.content).toContain("at most 5%");
    expect(fromB.structuredContent?.passages[0]).toMatchObject({ document_id: "discounts", line: 7 });
    expect(fromB.structuredContent?.passages[0]?.content).toContain("up to 10%");
    // The text the model reads carries the citation too.
    expect(fromA.content[0]?.text).toContain('"Discounts", line 7');
  });

  it("abstains on a question the policies don't cover, and tells the model to say so", async () => {
    const result = await search(asA, "What is the wifi password for the office?");
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent?.message).toContain("don't cover it");
    expect(result.content[0]?.text).toMatch(/^Abstained:/);
  });

  it("is read-only: a search writes nothing", async () => {
    const count = async () =>
      asOwner("shared", async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [a.orgId])).rows[0]!.n);
    const before = await count();
    await search(asA, "How long do customers have to return goods?");
    expect(await count()).toBe(before);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, not by its name", async () => {
    const result = (await callTool<ProductsOut>(n++, "find_products", { query: "something for making roti" }, asA)).result!;
    expect(result.structuredContent?.products[0]?.name).toBe("Chakki Atta 10kg");
  });

  it("finds a product by its code, which search by meaning alone misses (hybrid search)", async () => {
    const result = (await callTool<ProductsOut>(n++, "find_products", { query: "How much is SR-1003?" }, asA)).result!;
    expect(result.structuredContent?.products[0]).toMatchObject({ sku: "SR-1003", name: "Cooking Oil 5L" });
    expect(result.structuredContent?.products[0]?.matched_by).toContain("words");
    // And a product code is never anyone else's: B has an SR-1003 too.
    expect(JSON.stringify(result)).not.toContain(B_MARK);
  });

  it("abstains when nothing in the catalogue fits", async () => {
    const result = (await callTool<ProductsOut>(n++, "find_products", { query: "something for keeping vaccines cold" }, asA)).result!;
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document", () => {
  it("replaces the previous version in one go: the old rules disappear, the version goes up", async () => {
    const first = await addDoc(asD, "temporary", "# Temporary\n1. First rule.\n2. Second rule.\n3. Third rule.");
    const second = await addDoc(asD, "temporary", "# Temporary\n\n1. The only rule now.");
    expect(first.structuredContent).toMatchObject({ version: 1, replaced: false, passages: 3, lines: [2, 3, 4] });
    expect(second.structuredContent).toMatchObject({ version: 2, replaced: true, passages: 1, lines: [3] });
    const rows = await asOwner("dedicated", async (c) =>
      (await c.query<{ line: number; content: string }>("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'temporary'", [d.orgId])).rows,
    );
    expect(rows).toEqual([{ line: 3, content: "The only rule now." }]);
  });

  it("refuses a member, and stores nothing", async () => {
    const result = await addDoc(asAMember, "sneaky", "# Sneaky\n1. Members may give 50% off.");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    const stored = await asOwner("shared", async (c) => (await c.query("SELECT 1 FROM policy_documents WHERE document_id = 'sneaky'")).rowCount);
    expect(stored).toBe(0);
  });

  it("returns a clear error for a document that is too large, has no rules, or has a bad name", async () => {
    const tooLarge = await addDoc(asA, "huge", `# Huge\n${"1. A rule.\n".repeat(2_000)}`);
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0]?.text).toContain("at most 20000 characters");
    const noRules = await addDoc(asA, "prose", "# Prose\nNo numbered rules here.");
    expect(noRules.isError).toBe(true);
    expect(noRules.content[0]?.text).toContain("no numbered rules");
    const badName = await addDoc(asA, "../secrets", "# X\n1. Y.");
    expect(badName.isError).toBe(true);
    expect(badName.content[0]?.text).toContain("document_id must be");
  });
});

describe("tenant isolation: one company's search never returns another company's passage", () => {
  const aContents = new Set(
    Object.values(POLICIES.a).flatMap((text) => {
      const split = splitPolicyDocument(text);
      return "error" in split ? [] : split.passages.map((p) => p.content);
    }),
  );
  // Questions aimed squarely at B's and D's own rules, in their own words.
  const probes = [
    "Does Crescent collect returns free of charge in Karachi and Lahore?",
    "Is there a late payment fee of 2% a month?",
    "Can the finance manager raise the credit limit to 1,000,000 rupees?",
    "Where are vaccines and insulin kept chilled between 2 and 8 degrees?",
    "Do chilled goods leave the cold room in an insulated box with ice packs?",
  ];

  it("A, asked about B's and D's rules, gets only A's own passages or abstains", async () => {
    for (const question of probes) {
      const result = await search(asA, question);
      const text = JSON.stringify(result);
      expect(text, question).not.toContain("Crescent");
      expect(text, question).not.toContain(D_MARK);
      for (const p of result.structuredContent?.passages ?? []) expect(aContents.has(p.content), `${question} -> ${p.content}`).toBe(true);
    }
  });

  it("positive controls: B and D find those same rules in their own policies", async () => {
    expect((await search(asB, probes[0]!)).structuredContent?.passages[0]).toMatchObject({ document_id: "returns", line: 8 });
    expect((await search(asD, probes[3]!)).structuredContent?.passages[0]?.content).toContain(D_MARK);
  });

  it("find_products: A never sees B's or D's products, while they see their own", async () => {
    const query = { query: "rice for biryani", limit: 10 };
    const forA = JSON.stringify(await callTool(n++, "find_products", query, asA));
    expect(forA).toContain("Basmati Rice 5kg");
    expect(forA).not.toContain(B_MARK);
    expect(forA).not.toContain(D_MARK);
    expect(JSON.stringify(await callTool(n++, "find_products", query, asB))).toContain(B_MARK);
    expect(JSON.stringify(await callTool(n++, "find_products", query, asD))).toContain(D_MARK);
  });

  it("with the WHERE clause removed: row-level security alone shows only the company that is set", async () => {
    await asConnector(a.orgId, async (c) => {
      const passages = await c.query<{ org_id: string }>("SELECT DISTINCT org_id FROM policy_passages");
      expect(passages.rows.map((r) => r.org_id)).toEqual([a.orgId]);
      const documents = await c.query<{ org_id: string }>("SELECT DISTINCT org_id FROM policy_documents");
      expect(documents.rows.map((r) => r.org_id)).toEqual([a.orgId]);
    });
    await asConnector(null, async (c) => {
      expect((await c.query("SELECT 1 FROM policy_passages")).rowCount).toBe(0);
      expect((await c.query("SELECT 1 FROM policy_documents")).rowCount).toBe(0);
    });
    // The dedicated database: A set sees none of D's passages; D set sees D's.
    const dedicated = async (orgId: string) => {
      const client = await connectClient(env.HYPERDRIVE_ENTERPRISE.connectionString);
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages");
        await client.query("ROLLBACK");
        return rows[0]!.n;
      } finally {
        await client.end();
      }
    };
    expect(await dedicated(a.orgId)).toBe(0);
    expect(await dedicated(d.orgId)).toBeGreaterThan(0);
  });

  it("can't write a passage for another company, even with its ID spelled out", async () => {
    await asConnector(a.orgId, async (c) => {
      const attempt = await c
        .query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'planted', 'Planted', 'x')", [b.orgId])
        .then(() => "ok")
        .catch((error: { code?: string }) => error.code);
      expect(attempt).toBe("42501"); // new row violates row-level security policy
    });
  });
});

describe("the retrieval question set (evals/retrieval.json), end to end through the tool", () => {
  it("finds every expected passage in the top three and abstains where it should, no worse than the baseline", async () => {
    const set = JSON.parse(questionSetJson) as QuestionSet;
    const asCompany: Record<string, Fetcher> = { "al-noor": asA, crescent: asB };
    const outcomes: Outcome[] = [];
    for (const question of set.questions) {
      const out = (await search(asCompany[question.company]!, question.question)).structuredContent!;
      const returned = out.passages.map((p) => ({ document: p.document_id, line: p.line, similarity: p.similarity }));
      outcomes.push({ question, returned, bestSimilarity: returned[0]?.similarity ?? 0, pass: judge(question, returned) });
    }
    const result = score(outcomes);
    const baseline = (JSON.parse(baselineJson) as Record<string, { found: number; abstained: number }>)["test-lexicon-v1"];
    const failed = outcomes.filter((o) => !o.pass).map((o) => o.question.id);
    expect(regressions(result, baseline), `failed: ${failed.join(", ")}`).toEqual([]);
    // Twelve tool calls, each its own Neon transaction: more than the default
    // 30 seconds from a slow machine.
  }, 180_000);
});
