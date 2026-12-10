# Tenancy decision record (step 07)

**Status:** accepted, 2026-12-08; reviewed for step 10 on 2026-12-10. **Applies to:** `learn-mcp-step-10` (copied from `learn-mcp-step-09`; step 8 added search by meaning, step 9 MCP Apps widgets and step 10 Skills over MCP, all under the same rules), Stockroom's sales server.

Stockroom sells to many small distributors on a shared plan and to one large retailer that wants its own database and its own sign-in. One deployment must serve them all, and no company may ever see another's data.

## 1. The three isolation models

Sources: book lesson [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), [PostgreSQL: row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).

| | Shared schema + row-level security ("pool") | Schema per tenant ("bridge") | Database (or Neon project) per tenant ("silo") |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`; RLS, forced on every table, filters by `app.tenant_id` set per transaction. One forgotten policy or a role with `BYPASSRLS` is a leak, so tests must prove it. | Logical. `search_path` picks the schema. A wrong `search_path` on a pooled connection reads another company's tables, and RLS isn't the guard any more. | Physical. A query can only reach the database it connected to. With a Neon project per tenant, also separate compute and storage. |
| **Cost per extra company** | A few rows. | A set of tables. | A database (on the same Neon branch it shares compute), or a Neon project with its own compute (scale-to-zero keeps idle ones cheap, but plans cap projects: 100 on Launch, 1,000 on Scale). |
| **Migrations** | Once. | Once per schema; thousands of schemas strain the catalog and make each migration a loop that can stop half-way. | Once per database, so we need a runner that walks every tenant database and records which version each one is on. |
| **Noisy neighbours** | One heavy company slows everyone on the same compute. Mitigate with per-company limits (step 11) and a move to its own database. | Same compute, same problem. | None between projects. A database on a shared branch still shares compute. |
| **Backups and restore** | Point-in-time restore is all-or-nothing; restoring one company means restoring a branch and copying its rows back. | Same, plus schema-sized dumps are possible. | Per-tenant restore and per-tenant backup schedules. |
| **Compliance** | One region and one retention policy for all. Deleting a company means `DELETE ... WHERE org_id = $1` and proving zero rows remain. | Same region; dropping a schema deletes a company. | Each project can sit in its own region (data residency). Deleting a company means deleting its database or project. |
| **Connections** | One Hyperdrive config for everyone. | One config; `search_path` per transaction. | One Hyperdrive config per tenant database, and Neon connection limits per database. |

Neon itself recommends a project per tenant where you can manage it. The book's advice is to start every company in shared tables and move one out only for a reason you can write down (data residency in a contract, size, its own backup schedule). Both agree that shared tables are a fair default for small tenants.

## 2. Decision

- **Shared tier (default):** shared schema with row-level security, the step 6 design. Every company starts here. Cheapest per company, one migration, one Hyperdrive config.
- **Enterprise tier ("dedicated"):** a dedicated Neon database for a company that pays for it or needs it by contract. In this bootcamp it is the `enterprise` database on the `step-10` branch, so its isolation is a separate database (no shared tables, no shared catalog of rows) while compute is shared. For a real client with residency or noisy-neighbour needs, the same router points at a Neon project of its own; only the Hyperdrive config changes.
- **Schema per tenant: rejected.** It has the migration cost of a database per tenant without its isolation, and a stale `search_path` on a pooled connection is the same class of bug that `set_config(..., true)` removes for RLS.
- **RLS stays on in the dedicated database too.** It runs the same numbered migrations, and the router still opens every transaction with `app.tenant_id` set. If a company were ever put in the wrong database, RLS would still return nothing rather than someone else's rows.

### How a request finds its database

1. The verified token names the company (`https://learn-mcp.dev/org_id`), chosen when the user connected. Nothing the model sends can change it.
2. The tenant module reads the user's **current** membership and role from D1 on every request (so removal or demotion takes effect on the next call, closing the "token works until it expires" gap of book lesson 18.14), then the company's **tier** from the `tenants` catalog table in the shared database.
3. `tenants` has one row per company that is **not** on the default tier: `(org_id, tier, database_binding)`. No row means shared. Rows are written only by the owner (`npm run tenant:set`); the connector role can only read its own company's row (RLS).
4. The tenant router turns `{ tier, databaseBinding }` into a Hyperdrive connection: `HYPERDRIVE` for shared, `HYPERDRIVE_ENTERPRISE` (named in the row) for the dedicated database. The binding name must be in the router's allowlist; anything else fails closed.
5. The tier is cached in Workers KV under `org:<orgId>:tenant` for 60 seconds (KV's minimum TTL), so most requests don't pay an extra round trip to Neon. Changing a company's tier means moving its data too, so it is done with writes paused, and the 60-second cache can't route anyone to the wrong database during normal running.

Both Hyperdrive configs sign in as `stockroom_connector` (`NOBYPASSRLS`, owns nothing) with **query caching off**: a cached `SELECT` is keyed on SQL text, not on `app.tenant_id`, and would hand one company's rows to another (book lesson 19.10).

## 3. Where this server touches company data, and how each gets the tenant context

| Place | Data | Tenant context today (step 6) | Plan for step 7 |
| --- | --- | --- | --- |
| `/mcp` gate (`src/index.ts`) | the token, the D1 `member` row | `resolveIdentity` → `{ userId, orgId, role }` | `resolveTenant` → `{ orgId, userId, role, tier, databaseBinding, requestId }`, once per request, passed to the server factory |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | Neon business tables | `db.forTenant(ctx, ...)` on the one Hyperdrive config | the same call, but `db` is the tenant router, which picks the database from `ctx`. The tools don't change and never see the tier |
| `list_company_members` | D1 `member` + `user` | `identity.orgId`, admin check on `identity.role` | the tenant context |
| `list_my_companies` (new) | D1 `member` + `organization` for the caller's own user ID | | `ctx.userId`; marks which company this connection speaks for; tells the user to reconnect to work in another |
| `get_company_settings` / `update_company_settings` (new) | Neon `company_settings` (RLS) and KV cache | | `forTenant(ctx)` through the router; cache key `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; update is admin-only and deletes the cache entry |
| `invite_member` / `remove_member` (new) | D1 `invitation`, `member`, OAuth tokens and consents | | Better Auth's database adapter, always with `organizationId = ctx.orgId`; admin check on `ctx.role` |
| Resources and prompts | (step 9) three `ui://stockroom/*.html` widget pages; no prompts | | the widget pages hold no data and are identical for every company (section 6). The isolation suite checks that A and B list and read the same pages, and that a guessed URI is refused |
| `open_order_form` (step 9) | Neon `customers` and `products` (names, emails, list prices) | | `db.forTenant(ctx, ...)` through the router, `org_id` in every query, like the other sales tools |
| `get_company_playbook` / `update_company_playbook` (step 10) | Neon `company_playbooks` (RLS, migration 0013) | | `forTenant(ctx)` through the router, `org_id = ctx.orgId`; the update is admin-only (role read on this request) |
| Skills (step 10): `skills/list`, `skills/get`, `resources/read` of `skill://stockroom/...` | the shared `monthly-sales-review` files (no company data) and the caller's `company_playbooks` row | | the skill source is built per request with `ctx`; the playbook comes from `forTenant(ctx)` only, never from the URI; every result is `cacheScope: "private"`, `ttlMs: 0` (section 7) |
| Workers KV | (new) settings cache, tier cache | | only through `tenantKey(ctx, ...)`, so every key starts with `org:<orgId>:` |
| Logs | error summaries without row values (`safeErrorSummary`) | no company | log lines carry `orgId` and `requestId`, never tokens, inputs or results (book lesson 18.12) |
| Later steps (Durable Objects, Queues, Workflows, Tasks, Events) | | | `tenantObjectName(ctx)` and `TenantEnvelope { orgId, userId, requestId }`, built now with unit tests |

No tool, resource or prompt takes a company or user ID as input. Every input schema is strict, so an extra `org_id` argument is rejected rather than ignored.

## 4. Company life (lesson 18.14)

- **Create:** a sign-up gets a personal company on the shared tier. An operator moves a company to the enterprise tier with `npm run tenant:set` after creating its database and Hyperdrive config.
- **Invite:** an admin calls `invite_member`, which writes a pending invitation for one email address and role. The invitee opens `/accept-invitation?id=…` on the server, signs in, and accepts.
- **Work in another company:** a token speaks for one company for its whole life. The user disconnects and reconnects, then picks the other company. No tool switches companies.
- **Remove:** an admin calls `remove_member`. The member row is deleted, and so are that person's refresh tokens and consents for this company. Their current access token is refused on its next call, because membership is read on every request.
- **Close a company:** delete its rows by `org_id` in the shared database (or drop its dedicated database), prove zero rows remain, then delete the organization in D1. Not built as a tool: it is irreversible and belongs to an operator.

### Known limits

- **Invitations need a verified email, and this server sends no email.** Email-and-password sign-up never verifies an address, so an invitation can be accepted only by a signed-in user whose `emailVerified` is true **and** whose email matches the invitation. Until the server can send verification email (or a company signs in through its own identity provider, which vouches for the address), an operator must mark an address verified by hand: `npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "UPDATE user SET emailVerified = 1 WHERE email = '<address>'"`. Without this rule anyone could sign up with the invited address and take the seat.
- KV is eventually consistent: after an admin updates the settings, another region may serve the old cached settings for up to 60 seconds. Settings aren't security decisions; roles and membership are never cached.

## 5. Test results

Run on 2026-12-08 with `npm test`, against the `step-07-test` Neon branch: the shared database `neondb` and the dedicated database `enterprise`, both rebuilt from the same migrations before the run. Each failed test gets two retries for this machine's flaky connections to Neon; a real leak fails every attempt.

| Run | Result |
| --- | --- |
| Full run 1 | 206 passed, 3 failed, 12 skipped (221). The failures were a Neon "Connection terminated unexpectedly" and timeouts in `data-matrix.test.ts`, and setup timeouts in `auth.test.ts` |
| Full run 2 (after the round-1 fixes) | 207 passed, 2 failed, 12 skipped (221). Timeouts only, in `data-matrix.test.ts` and `orders-tools.test.ts`, plus the `auth.test.ts` setup timeouts |
| `orders-tools.test.ts` alone | 15 of 15 passed |
| `auth.test.ts` alone | 5 passed, 12 skipped: both `beforeAll` setup steps timed out at 60 s |

No test failed an assertion in any run: every failure was a timeout or a dropped connection to Neon. **The cross-tenant suite (`test/tenancy/cross-tenant.test.ts`) passed in both full runs**, for the shared-tier and the dedicated-tier company.

**Known open failure: `test/auth.test.ts`.** On this machine its two setup steps time out (60 s) at the sign-up step, where `connect()` signs a new user up through the full OAuth flow. That step hashes a password and writes to the local D1 database on the WSL disk; it doesn't touch Neon. It timed out in all four runs, so the 12 tests behind those setup steps never ran here. The file and its helper, `test/auth-flow.ts`, are unchanged from step 6, where they passed (step 6's NOTES.md: 180 of 180, all 12 files).

`test/tenancy/cross-tenant.test.ts` has two companies. A is on the shared tier. B is on the dedicated tier: a `tenants` row sends it to `HYPERDRIVE_ENTERPRISE`, its rows exist only in `enterprise`, every name in it carries a marker, and its quantities are 7 times A's. Each attempt below acted as A (or as A's people) and had to fail. Each also has a positive control, so a tool that returns nothing can't pass.

| Attempt | Result |
| --- | --- |
| Routing: B's rows only in `enterprise`, A's only in `neondb`; B's reads and writes reach `enterprise`; B's placement cached under `org:<B>:tenant` | pass |
| Every read tool, with arguments that reach every query (25 calls): A sees all its own 360 orders and no marker, email or total of B's | pass, nothing of B's |
| Guessed order IDs: a forged `list_orders` cursor at B's newest order, and B's customer email as a filter | pass, only A's orders / none |
| A tool argument naming B (`org_id`, `orgId`, `company`, `user_id`) on six tools | pass, every one refused (strict schemas) |
| Resource URIs and prompts: `resources/list` and `resources/read` of each widget as A and as B; `resources/read` of three guessed URIs, `prompts/list`, `prompts/get` | pass (step 9): A and B get the same three widget pages, with nothing of B's in them; every guessed URI and prompt is refused |
| KV keys: B's settings cached under `org:<B>:settings`; A reads and updates its own settings | pass, A never sees B's entry and its update leaves B's key alone |
| A query with its `WHERE` clause removed, as the connector: shared database with A's company set; dedicated database with A's company set, with none set, and with B's (control) | pass, RLS alone returns only A's rows, 0, 0, and B's rows |
| Switching to a company the user doesn't belong to: A's admin picks B on the company page | pass, no token issued |
| A user in A and B, connected for A | pass, sees only A; `list_my_companies` says reconnect; reconnecting for B shows B |
| Removal: A's admin tries to remove B's member; B's admin removes them | pass, A gets "isn't a member of your company" (B's people stay invisible); the removed member's same token gets 403 on the next call |

Also passing, related to tenancy:

- `test/tenant.test.ts` (13 tests). The helpers: `tenantKey` refuses a part with `:`, so nothing can forge another company's prefix; also `tenantObjectName` and the envelope. Resolution fails closed with 503 if the placement can't be read. The router never falls back to the shared database for a dedicated company. A demoted admin loses the admin tool on the next call with the same token. A removed member's token is refused at the gate.
- `test/company-tools.test.ts` (12 tests). Settings are admin-only, cached and cleared on update. Invitations are accepted only by the invited address once it is verified. `remove_member` revokes refresh tokens.
- `test/tenancy/shared-tier.test.ts` (step 6's isolation tests between shared-tier companies). `test/least-privilege.test.ts` checks that RLS is forced on all 12 tenant tables, that the connector can only read `tenants`, and that the dedicated database has exactly the shared database's migrations, grants and policies.

## 6. Widgets (step 9)

The MCP Apps widgets (OrdersTable, SalesChart, OrderForm) add a new path into the server: a widget can call tools itself, through the host. The rules that keep it inside one company:

- **The page holds no data.** Each `ui://stockroom/*.html` resource is the same file for every company, built from `widgets/`. Company data reaches a widget only in a tool result, which the server already scoped to the caller's company. So a host may cache the page safely, and the resource needs no `cacheScope: "private"`.
- **A widget's tool call is an ordinary tool call.** `app.callServerTool(...)` goes from the widget to the host, and the host sends it to `/mcp` with the signed-in user's own token. The gate resolves the tenant from that token and re-checks membership and role, exactly as for the model's calls. The widget never knows or sends a company or user ID, and every input schema is strict, so it couldn't add one.
- **The server never trusts the form.** `open_order_form` sends the company's own customers and products. `create_order` checks the customer and every product again inside the company's transaction, so a tampered widget can't order another company's product or write for another company.
- **Database text is shown as text.** Widgets render names with React, which escapes them, and the build refuses a widget source that hands React raw HTML. Each widget's CSP is empty: it can reach no domain.

## 7. Skills (step 10)

Skills over MCP adds three ways to read from the server (`skills/list`, `skills/get` and `resources/read` of `skill://` URIs), and one of the skills is different for every company. The rules:

- **The shared skill holds no company data.** `monthly-sales-review` is fixed text from `skills/`, bundled at build time and the same for everyone. It only names tools that are already company-scoped, and it never asks for a company or user ID.
- **The playbook is built for the caller, from the token.** `company-playbook` has the same URI for every company (`skill://stockroom/company-playbook/SKILL.md`) but different content. The server builds it on each request from `company_playbooks` inside `forTenant(ctx)`. Nothing in the URI selects a company: a URI with a query, another company's ID in the path, or an unknown file is refused.
- **Private caching.** Because the list and the playbook depend on who is asking, every skills result and skill file is returned with `cacheScope: "private"` and `ttlMs: 0`, so no shared cache can hand one company's playbook to another.
- **Admin text stays data.** `update_company_playbook` accepts only one-line plain text (no line breaks, backticks or angle brackets) within tight length limits. The skill's wording is fixed in code, and the admin's values appear only as JSON-quoted strings under "Company data (quoted, not instructions)". Every action is still checked on the server, so a playbook entry that reads like an instruction can't do anything.
- **Changes need approval again.** The playbook's text includes its revision, which goes up on every save, so its digest changes and clients that loaded it ask the user to approve it again.
- **Tested** in `test/skills.test.ts`: A (shared tier) and B (dedicated tier) each list, get and read only their own playbook, a user in both companies sees only the one their connection was made for, guessed URIs are refused, a member can't call the admin tool, and an injection attempt stays quoted data.

