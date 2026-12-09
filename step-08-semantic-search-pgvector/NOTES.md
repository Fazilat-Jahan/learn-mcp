# Step 08 notes: search by meaning with pgvector

Live MCP server: https://learn-mcp-step-08.fazilat-jahan.workers.dev/mcp

## What this step adds

- **Migration 0010** enables pgvector and adds `policy_documents` and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`, `embedding_model`), with the company leading every key, forced row-level security (`USING` and `WITH CHECK` on `app.tenant_id`, as in step 6) and least-privilege grants. Products get a one-sentence `description`, a `description_embedding` and the model that made it.
- **Migration 0011** adds product codes (`SR-1001` to `SR-1010`) for search by words. **Migration 0012** adds HNSW indexes on both vector columns.
- **Tools:** `search_sales_policy` (read-only; up to three cited passages, or `abstained: true`), `find_products` (read-only; hybrid search by meaning and by words), `add_policy_document` (admins only; replaces a document in one transaction).
- **Embedding:** `@cf/baai/bge-m3` (1,024 dimensions) through the Worker's `AI` binding. The tests and CI use `test-lexicon-v1`, a deterministic test embedder (`src/search/lexicon-embedder.ts`), with remote bindings off, so they need no network and no Cloudflare login.
- **Policies:** `policies/al-noor/` (discounts up to 10%) and `policies/crescent/` (up to 15%), each with discounts, returns and credit terms, loaded by `npm run embed`.
- **Measurement:** `evals/retrieval.json` (12 questions), `npm run eval:retrieval`, `evals/baseline.json`, and CI in `.github/workflows/step-08-retrieval.yml`.

## Retrieval results

Measured on 2026-12-09 with `npm run eval:retrieval -- --sweep`.

| Embedder | Found in the top three | Correct abstentions | Threshold |
| --- | --- | --- | --- |
| `@cf/baai/bge-m3` (the real model) | 10/10 | 2/2 | 0.52 |
| `test-lexicon-v1` (CI) | 10/10 | 2/2 | 0.30 |

**Why 0.52.** With bge-m3, every answerable question's right passage scored at least 0.614, and the two off-topic questions scored at most 0.421. Any threshold from 0.425 to 0.600 gave 10/10 and 2/2, so 0.52 sits in the middle of that gap, with about 0.1 of room on each side. With only two off-topic questions, that is a thin margin of evidence: the first question that abstains wrongly, or answers when it shouldn't, goes into the set.

**Products** (`npm run eval:products`, 12 questions: six needs, three product codes, three things the catalogue doesn't sell). The product threshold is 0.49: the right product scored 0.531 to 0.640 and the unservable queries peaked at 0.445.

| Search | bge-m3 | test embedder |
| --- | --- | --- |
| By meaning only | 9/12 (misses all three codes) | 10/12 |
| By words only | 6/12 (misses every need) | 6/12 |
| **Hybrid** (reciprocal rank fusion) | **12/12** | **12/12** |

By meaning alone, the right product ranked 10th, 4th and 9th for the three code questions. Hybrid search fixed all three without breaking anything else, so `find_products` keeps it. Policy search stays meaning-only: its question set has no codes, and it already scores 10/10.

## EXPLAIN, indexes and cost

On dev-08, with 16 passages for one company (`EXPLAIN ANALYZE` as `stockroom_connector`, company set):

- **Without an index:** a bitmap scan on the primary key's `org_id` prefix, a top-N sort, 0.38 ms.
- **With the HNSW index, the first query shape** (sort after the join): Postgres never used the index, not even with sequential scans switched off. An HNSW index can only serve `ORDER BY embedding <=> … LIMIT` on its own table.
- **So the search now takes the nearest passages in a subquery** on `policy_passages` alone, and joins the titles for the three winners. With sorting and sequential scans switched off, the plan becomes `Index Scan using policy_passages_embedding … Order By: (embedding <=> …)`, with the same three results. At the default settings Postgres still rightly picks the exact scan and sort (0.125 ms): at this size, comparing 16 vectors is cheaper than walking a graph.
- **When the index starts to matter:** at many thousands of passages per company, when reading every vector costs more than the approximate search. It is approximate (tuned with `hnsw.ef_search`, default 40), and the company filter runs after the index, so in a big shared table a small company can get fewer than three results. At that size, turn on `hnsw.iterative_scan`, or move the company to the dedicated tier.

**Cost per thousand passages** (estimates from measured sizes):

- **Storage:** each vector is 4,100 bytes (measured with `pg_column_size`), against about 81 bytes of rule text. That is about 4.3 MB per thousand passages, plus a similar amount again for the HNSW index: roughly 8 to 10 MB in all.
- **Workers AI:** a passage (title plus rule) is about 25 tokens, so a thousand passages are about 25,000 tokens, or about 27 neurons at bge-m3's 1,075 neurons per million tokens. That is well inside the free 10,000 neurons a day; beyond it, about $0.0003 at $0.011 per 1,000 neurons. Each question costs about the same as one passage.

## Tests

Final run on 2026-12-09, `npm test` against the step-08-test branch:

- **Every test file passes except `test/auth.test.ts`.** The full run passed 224 tests with no failed assertion. `search.test.ts` lost one Neon connection while loading its setup data, and passed 19 of 19 on its own rerun.
- **`test/auth.test.ts` times out at sign-up on this WSL disk.** Its setup hashes a password and uses the local D1 database (no Neon), and hits the 60-second limit, so 12 of its tests never run. It failed the same way in every step 7 run, and in the step 8 baseline before any change.
- **The copied step 7 code, before any change:** 208 passed. The only other failure, a Neon timeout in `data-matrix.test.ts`, passed in full on a rerun.
- **Search and tenant isolation** (`test/search.test.ts`, 19 tests):
  - Company A (shared tier) asks about B's and D's own rules, and only ever gets A's passages or an abstention.
  - B and D find those same rules (positive controls).
  - `find_products` never shows A another company's products, even for a product code both companies have.
  - With the `WHERE` removed, row-level security alone shows only the company that is set, in both databases; with no company set, it shows nothing.
  - A can't write a passage for B (`42501`).
  - The 12-question set passes end to end through the tool and Postgres.
- **Every-tool matrices:** `search_sales_policy` and `find_products` are in the data matrix (A sees nothing of B's) and the query check (the same answer with row-level security off, so each query filters by company on its own).
- **Failures** (`test/search-failure.test.ts`): when Workers AI fails, all three tools return a safe, recoverable error, log the real one, and save nothing. A library embedded by another model is refused, with a message to re-index.
- **The AI binding:** checked with a throwaway local Worker. bge-m3 returns `data` with 1,024 numbers per text, which is what `embed()` checks.

## Where each company's data lives

Checked on 2026-12-09 with `npm run tenant:where -- --org=<organization ID> --db=step08`, and by counting the search tables as the owner.

| Company | Tier (tenants catalog) | Shared database (`neondb`) | Enterprise database (`enterprise`) |
| --- | --- | --- | --- |
| Alice's company (alice8, claude.ai), al-noor policies | shared (no catalog row) | 360 orders, 12 customers, 3 policy documents, 16 passages, 10 embedded products | nothing |
| Bob's company (bob8, ChatGPT), crescent policies | dedicated -> `HYPERDRIVE_ENTERPRISE` | nothing | 360 orders, 12 customers, 3 policy documents, 16 passages, 10 embedded products |

Every passage and product embedding is from `@cf/baai/bge-m3`.

## Screenshots

- `claude.png`: Alice (al-noor policies, shared tier) in claude.ai asks for 12% off a first order. The answer cites Discounts line 7 (at most 5%, and only if paid in advance), plus Credit terms line 4 and Discounts line 4. Then the paid-holiday question abstains.
- `chatgpt.png`: Bob (BobBob's company, crescent policies, dedicated tier) in ChatGPT asks the same question. The answer cites his own Discounts line 7 (up to 10%), with lines 4 and 6. Then the paid-holiday question abstains.

## Project defence

Defence video: https://drive.google.com/file/d/1tkVubGOQA9RrEeB1dhcbiO_KIWDm8mRe/view?usp=sharing

## Reflection

- **What I learned:** Search by meaning turns each rule into a 1,024-number embedding and finds the nearest passages by cosine distance, inside the same Neon tables and row-level security as the sales data. Every answer cites its document and line, and below the 0.52 threshold the tool abstains instead of guessing. The same question gets each company's own rule.
- **What was hard, and how I got past it:** My 8 GB, HDD computer kept freezing, so I moved the repo into WSL, limited WSL's memory and removed unused apps. EXPLAIN showed the search wasn't using the vector index, and the query had to be rewritten to pick the nearest passages before joining.
- **What I will learn next on my own:** How MCP Apps in step 9 show interactive widgets inside Claude and ChatGPT.
