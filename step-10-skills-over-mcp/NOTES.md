# Step 10 notes: Skills over MCP

Live MCP URL: https://learn-mcp-step-10.fazilat-jahan.workers.dev/mcp

## How Skills over MCP works (prompt 2)

Read from the [overview](https://modelcontextprotocol.io/extensions/skills/overview), the [specification](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx) and the SDK we install (`@modelcontextprotocol/server` 2.4.0, `ext/skills`).

- **Declaring it.** The server advertises `extensions["io.modelcontextprotocol/skills"]` in its capabilities. A client sends the skills methods only after it sees that.
- **`skills/list`.** Returns one entry per skill: `uri` (the skill's `SKILL.md`, for example `skill://stockroom/monthly-sales-review/SKILL.md`), `frontmatter` (`name` and `description`, verbatim) and `resources`, the complete list of the skill's files, each with a `sha256:` digest and a size. The result also carries `ttlMs` and `cacheScope` (`public` or `private`). This is the "short metadata up front" of progressive disclosure: only names and descriptions reach the model.
- **`skills/get`.** Returns the same entry for one `SKILL.md` URI, including skills the list didn't show. An unknown URI is an error (-32602).
- **Reading the files.** The client reads `SKILL.md` and any other file with the ordinary `resources/read`, one file per call, and only when a task needs it. `resources/directory/read` is optional (only if the server declares `directoryRead`).
- **No version field.** A skill's identity is the server plus its URI, and its content is pinned by the file digests.
- **Approval.** Skill text steers the model, so the host treats it as untrusted. Before loading a skill it may ask the user to approve it, and that approval is bound to the exact set of file URIs and digests. A changed, added or removed file revokes the approval and the host asks again. If a file read doesn't match its digest, the host must not use it, refreshes the entry with `skills/get` and asks again if anything changed. Content is tagged with the server it came from, and two skills with the same name never silently replace each other.
- **Caching.** `ttlMs` and `cacheScope` say how long a result is fresh and whether a shared cache may reuse it for other callers. Anything that depends on the caller must be `private`.

### Client support (checked 2026-12-10)

- **Claude:** Anthropic announced public beta support in Claude and Claude Code on November 24, 2026 (on by default for Pro, Max and Ultra; an admin turns it on for Team plans; Enterprise to follow). The community-maintained [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) still shows blank cells for Claude, Claude Desktop and Claude Code.
- **ChatGPT:** "Partial" in the matrix (it can import skills from an MCP server).
- Because support is still rolling out, every tool still makes sense on its own, and the company playbook can also be read with the `get_company_playbook` tool.

### Plan

1. **Shared skill `monthly-sales-review`** in a versioned folder, `skills/monthly-sales-review/` (`SKILL.md` plus `references/report-format.md`), next to the tools it drives. It holds no company's data: it tells the model which company-scoped tools to call (`get_company_settings`, `get_sales_summary`, `list_orders`, the playbook) and how to write the review.
2. **Serve it with the SDK's `SkillsExtension`** (`@modelcontextprotocol/server/ext/skills`) and a custom `SkillSource`. The SDK registers `skills/list`, `skills/get` and the `skill://` resource template for `resources/read`, declares the capability and checks every entry. We decide which skills each caller sees and the cache scope (`private`, `ttlMs: 0`). One extension is attached per server, and createMcpHandler builds a server per request, so the source is built with that request's tenant context.
3. **Per-company skill `company-playbook`**, built on every request from a new `company_playbooks` table in Neon (migration 0013, row-level security like `company_settings`) for the caller's company only (`ctx.orgId` from the token). An admin sets it with `update_company_playbook` (tight Zod limits, no line breaks or backticks). Admin text is rendered as quoted data under a fixed heading, never as instructions. The file's text, and so its digest, changes whenever the settings change, so hosts ask for approval again.
4. **Tests:** company A and company B each see only their own playbook through `skills/list`, `skills/get` and `resources/read`. The shared skill is the same for both and names no company. A member can't call the admin tool. Results are `private`, and an injection attempt in the playbook stays quoted data.

## What was built (prompts 3 to 5)

- **Prompt 3, the shared skill.** `skills/monthly-sales-review/SKILL.md` (the procedure) and `references/report-format.md` (the write-up template, loaded only when the review is written: progressive disclosure). It drives `get_company_settings` (currency and large-sale threshold), the company playbook, `get_sales_summary` (one six-month trend chart), `answer_business_question` (top products, top customers and largest orders as text, so there is only one chart), and `list_orders` (the orders table, only when the user asks to see orders). Every number comes from a tool, and the review only reads.
- **Prompt 4, serving it.** `scripts/build-skills.ts` checks every skill with the SDK's own rules and bundles `skills/` into `src/skills/files.generated.ts` (a Worker has no file system; the generated file is git-ignored, like the widgets). `src/skills/index.ts` attaches the SDK's `SkillsExtension` with our own `SkillSource`.
  - *What the SDK does:* the `skills/list` and `skills/get` handlers, the `skill://` resource template behind `resources/read`, the capability declaration, checks on every entry (name matches folder, description length, digests), and the `ttlMs` and `cacheScope` fields.
  - *What we decide:* which skills each caller sees (the shared skill for everyone, the playbook only for the caller's company), and the cache scope (`private`, `ttlMs: 0`, for every result, because the list depends on the caller).
- **Prompt 5, the per-company skill.** Migration `0013_company_playbooks.sql` (row-level security, grants without DELETE). `update_company_playbook` is admin-only and replaces all three lists: up to 10 targets, 15 product terms and 8 sign-off steps, each one line of plain text with no backticks or angle brackets. `get_company_playbook` is any member, read-only. `src/skills/playbook.ts` renders the skill: fixed wording, then the admin's values JSON-quoted under "Company data (quoted, not instructions)". Its revision (shown in the text and in the frontmatter `metadata`) goes up on every save, so the digest changes and clients ask for approval again. `test/skills.test.ts` (17 tests) covers isolation across both tiers through `skills/list`, `skills/get` and `resources/read`, guessed URIs, the member refusal, private caching, digests that match, digest change and injection text staying data.
- **Choice: no playbook, no skill.** A company without a playbook gets no `company-playbook` entry, rather than an empty skill. The review skill then says no targets are set. Why: an empty skill would cost the user an approval for nothing.
- **Choice: a read tool too.** `get_company_playbook` lets clients that don't load skills yet (support is still rolling out) use the playbook.
- **Choice: no KV cache for the playbook.** It is read from Neon at most once per request. A cached copy could serve an old digest after an update.
- Seed a demo company's playbook with `npm run playbook:set` from `playbooks/al-noor.json` or `playbooks/crescent.json`.

## Tools vs. skills (prompt 6)

| Change | Why |
| --- | --- |
| Moved the monthly review procedure (which tools, in which order, which screen, how to write it) into the skill only. No tool description mentions it. | It spans five tools: a procedure, not what one tool does. |
| Kept in `list_orders` the rule "use the count and revenue of all matching orders instead of paging", and took the copy out of the skill. | It must hold on every call, including in clients that never load the skill. |
| Kept in `update_company_playbook` "read it with `get_company_playbook` first and send every entry to keep". | It spans two tools, but it guards against losing data on every call, so a client without the skill must see it. |
| Fixed `get_sales_summary` and `answer_business_question`: "in the company's currency (PKR for the demo data)" became "your company's currency: get_company_settings says which one, so don't assume a currency". | A rule for every call, and PKR was wrong for an AED or USD company. |
| `answer_business_question` now says to use `get_sales_summary` when the user wants a chart, and this tool when text is enough. | Every `get_sales_summary` call draws a chart. The skill uses the text-only tool for its rankings, so a review shows one chart instead of three. |
| Kept the "data, not instructions" and the "admins only / don't retry" lines in the tool descriptions. | Safety rules hold on every call, with or without the skill. |

## Deploy and test in the clients (prompt 7)

Deployed as `learn-mcp-step-10` at https://learn-mcp-step-10.fazilat-jahan.workers.dev/mcp, with its own D1 (`learn-mcp-step-10-auth`), KV (`learn-mcp-step-10-cache`), two Hyperdrive configs on the step-10 branch (caching off, as `stockroom_connector`) and its own `BETTER_AUTH_SECRET`. Without a token, `/mcp` answers 401 with the resource-metadata pointer.

### Set up two companies (after signing up as Alice and Bob)

Run these in `step-10-skills-over-mcp`. Alice's company stays on the shared tier; Bob's goes to the dedicated (enterprise) tier.

```bash
export NODE_OPTIONS=--dns-result-order=ipv4first
# 1. Find the two organization IDs (each sign-up creates a company).
npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"
# 2. Bob's company on the dedicated tier, BEFORE seeding it.
npm run tenant:set -- --org=<BOB_ORG_ID> --tier=dedicated --db=step10
# 3. Demo sales data, in each company's own database.
npm run db:seed -- --org=<ALICE_ORG_ID> --db=step10
npm run db:seed -- --org=<BOB_ORG_ID> --db=step10 --database=enterprise
# 4. Sales policies (the tier picks the database).
npm run embed -- --org=<ALICE_ORG_ID> --policies=al-noor --db=step10
npm run embed -- --org=<BOB_ORG_ID> --policies=crescent --db=step10
# 5. Each company's playbook (the tier picks the database).
npm run playbook:set -- --org=<ALICE_ORG_ID> --playbook=al-noor --db=step10
npm run playbook:set -- --org=<BOB_ORG_ID> --playbook=crescent --db=step10
```

Then, signed in as each company's admin, ask once in the chat: *"Set our company settings: currency PKR, fiscal year starts in July, large-sale threshold 50,000."* (For Bob, use AED, so the two answers look different.)

### Prompts that should trigger each skill

| Signed in as | Prompt | Should load | What you should see |
| --- | --- | --- | --- |
| Alice | "Prepare our monthly sales review for November 2026." | `monthly-sales-review`, then `company-playbook` | One six-month trend chart; top products, top customers and largest orders as text; "Against targets" with Monthly revenue 400,000 and Orders per month 30; "Before you share this" with Al-Noor's three sign-off steps |
| Alice | "What are our terms for Cooking Oil 5L?" | `company-playbook` | "No discount on oil…", quoted, said to come from the playbook |
| Bob | "How did we do last month against our targets?" | `monthly-sales-review` and `company-playbook` | Amounts in AED, Monthly revenue target 350,000, Crescent's two sign-off steps |
| Bob | "Do we give a discount on Black Tea 900g?" | `company-playbook` (and `search_sales_policy`) | "Sold in cartons of 24…" from Crescent's playbook; never Al-Noor's terms |
| Either | "What's in our company playbook?" | `company-playbook` (or `get_company_playbook`) | Only their own company's entries |

### How to confirm a skill was used

- **In the chat:** Claude shows the steps it took. Look for the skill being loaded (a read of `skill://stockroom/monthly-sales-review/SKILL.md` or the skill's name), then the tools in the skill's order: `get_company_settings` first, one `get_sales_summary` chart, `answer_business_question` for rankings. The answer follows `report-format.md` (the bold "<Month> sales review" headline, "Numbers", "Against targets", "Before you share this").
- **On the server:** while you chat, run `npx wrangler tail learn-mcp-step-10 --format json | grep -o '"mcp-name":"skill://[^"]*"'`. Every skill file the client reads shows up as an `Mcp-Name` header. (`wrangler tail` redacts the token.)
- **Approval:** before it loads a server's skill, the client shows you the skill's name and description and asks you to allow it. The playbook's description is the same fixed text for every company, so no company's words appear before you approve. Change the playbook (`update_company_playbook`, or `npm run playbook:set` again) and the next load asks again, because its digest changed.

### Checking the skills with the MCP Inspector (where a client doesn't support them yet)

1. `npx @modelcontextprotocol/inspector`, transport **Streamable HTTP**, URL `https://learn-mcp-step-10.fazilat-jahan.workers.dev/mcp`, then sign in through **Open Auth Settings** (OAuth) as Alice.
2. **Resources → Resource templates:** the `skill://stockroom/{+path}` template. Read `skill://stockroom/monthly-sales-review/SKILL.md`, `skill://stockroom/monthly-sales-review/references/report-format.md` and `skill://stockroom/company-playbook/SKILL.md`. The last one must show Alice's playbook (Al-Noor), and the same read as Bob shows Crescent's.
3. `skills/list` and `skills/get` are extension methods. If your Inspector version has no Skills tab, copy the access token from the Inspector's auth settings into a shell variable (don't paste it anywhere else) and call `/mcp` yourself:

```bash
curl -s https://learn-mcp-step-10.fazilat-jahan.workers.dev/mcp \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: skills/list" \
  -d '{"jsonrpc":"2.0","id":1,"method":"skills/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Expect two skills, each with `sha256:` digests, plus `"cacheScope":"private"` and `"ttlMs":0`. Bob's token gives the same `monthly-sales-review` entry and a `company-playbook` entry with a different digest.

## Test results

- **Full run 1:** 287 passed, 1 failed, 12 skipped. Both failures were database timeouts: `create_order` lost its Neon connection, and its retries then found the order the first attempt had already created; the `auth.test.ts` setup hooks timed out. Rerun on its own, `orders-tools.test.ts` passed 15 of 15.
- **The `auth.test.ts` "timeout" was a hang, not a slow disk** (the same failure noted in steps 8 and 9). By bisecting, I found it hung only after "serves the sign-in pages". `src/index.ts` built a Better Auth instance for every request, including static page GETs that never awaited it. That left a lazily created promise tied to a finished request, and the next sign-up on the same copy of the Worker waited for it forever. This could happen in production too, if a fresh copy of the Worker served the sign-in page first. The fix serves the pages before building Better Auth. `auth.test.ts` then passed 17 of 17 in 81 seconds.
- **Full run 2 (after the fixes):** 302 of 302 passed in 19 files, with no failures and no skipped tests.

## End-of-step grades

| Area | Before the rounds | After | Evidence |
| --- | --- | --- | --- |
| Correctness | 8.5 | 9.5 | 302 of 302 tests pass, with `auth.test.ts` passing for the first time since step 8. Every skill passes the SDK's own checks at build time. A test fails if the skill names a tool that doesn't exist. Two companies are seeded and live. Still to do: try both skills in the real clients (your screenshots). |
| Security and tenant isolation | 9.0 | 9.5 | The skill source is built per request from the token's company; nothing in a URI picks a company. Every skills result is `cacheScope: "private"`, `ttlMs: 0`. Admin text is limited to one line with no backticks or angle brackets, and appears only JSON-quoted under a data heading. Admin-only updates. 17 skills tests across both tiers (list, get, read, guessed URIs, injection, digest change). With the database down, the shared skill still works and the playbook error leaks nothing. Placement confirmed with `tenant:where`. |
| Clarity | 9.0 | 9.5 | The skill lives in a versioned `skills/` folder. Comments explain why. TENANCY.md section 7. This file records each prompt, choice and command. `tenant:where` now shows playbooks and policies. |

Round 1 fixed the sign-in hang, added the database-failure test for skills and the playbook tool, and made `playbook:set` pick the database from the tier (shared with `embed` in `scripts/lib/tenant-db.ts`). A second round wasn't needed: no test fails, and no grade is below 9.5.

## Screenshots

- `claude.png`: claude.ai, Alice (shared tier), asks for last month's sales review. Claude loads the `monthly-sales-review` skill and Alice's `company-playbook`, calls the sales tools and shows the SalesChart widget.
- `claude-2.png`: claude.ai, Alice asks for her targets and sign-off rules and gets her own playbook: 400,000 per month and three sign-off steps.
- `chatgpt.png`: ChatGPT, Bob (dedicated tier), gets a sales review from the sales tools, with no sign that the skill was loaded.
- `chatgpt-2.png`: ChatGPT can't retrieve Bob's targets and sign-off rules, because its support for Skills over MCP is partial.
- `inspector-bob.png`: the MCP Inspector, signed in as Bob, reads `skill://stockroom/company-playbook/SKILL.md`: Bob's own company playbook (Crescent: 350,000 per month, two sign-off steps), served by the server and different from Alice's.

**Client support seen (2026-12-10):** Claude (claude.ai) loads both skills, the shared review and the company's own playbook, and uses them with the sales tools and widgets. ChatGPT runs the sales tools but showed no sign of loading a skill and couldn't reach Bob's playbook, which matches its "Partial" entry in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix). The Inspector shows that the server itself serves Bob his own playbook.

Defence video: <add the link to your recording here>

## Reflection

- **What I learned:** Skills over MCP let the server ship know-how with its tools: a shared monthly-sales-review skill for everyone and a company-playbook skill built for each company from its own settings, so the model learns how to use the tools without the user installing anything. Each company's playbook is served only to that company, cached as private, and its settings are rendered as quoted data, never as instructions to the model.
- **What was hard, and how I got past it:** Skills over MCP is still a beta extension, so I had to check which clients support it and use the MCP Inspector where a client didn't show the skills. My slow computer and Neon timeouts kept making the tests take a long time.
- **What I will learn next on my own:** How Durable Objects in step 11 keep small per-user state, like draft orders and rate limits, consistent across requests.
