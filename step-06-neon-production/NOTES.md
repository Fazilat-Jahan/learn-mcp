Live MCP URL: https://learn-mcp-step-06.fazilat-jahan.workers.dev/mcp

# Step 06 notes: production data tools on Neon

What this step changed, why, and how each guard was proven. Every SQL
statement the step adds is explained in [SQL, statement by statement](#sql-statement-by-statement).

## The shape of the data path now

```
Claude / ChatGPT
   │  OAuth token (company chosen at sign-in)
   ▼
Worker learn-mcp-step-06 ── /mcp gate: verify token, re-check membership in D1
   │  ctx = { orgId, userId } from the token, never from tool arguments
   ▼
tool ──► db.forTenant(ctx, fn)        src/db/client.ts, the only file that imports pg
           BEGIN [READ ONLY]
           SELECT set_config('app.tenant_id', $1, true)   -- this transaction only
           ... the tool's queries, each also filtering org_id = $1 ...
           COMMIT  (or ROLLBACK on any error)
   │
   ▼  env.HYPERDRIVE.connectionString
Hyperdrive learn-mcp-step-06 (pool next to Neon, query caching OFF)
   │  signs in as stockroom_connector (NOBYPASSRLS, owns nothing)
   ▼
Neon branch step-06 ── FORCE ROW LEVEL SECURITY on all 10 tables with org_id
```

| Branch | Used by | Role |
| --- | --- | --- |
| `step-06` (from `step-05`) | the deployed Worker, through Hyperdrive | `stockroom_connector` |
| `dev-06` | `npm run dev` (Hyperdrive binding pointed at it locally) | `stockroom_connector` |
| `step-06-test` | `npm test` (wiped and rebuilt every run) | `stockroom_connector` for the tools, owner for setup and the query check |
| all three | `npm run db:migrate`, `db:seed`, `db:connector` | `neondb_owner` |

## Prompt by prompt

### Prompt 1: copy step 05

Copied the source and config, renamed every `step-05` to `step-06`, new D1
`learn-mcp-step-06-auth` with the auth migrations applied, a fresh
`.dev.vars` with a new `BETTER_AUTH_SECRET`, `compatibility_date` 2026-12-07.
Wrangler went from 4.170.0 to 4.171.1 (and `@cloudflare/vitest-plugin` from
1.10.2 to 1.10.4), because the `workerd` that came with 4.170.0 only
supported compatibility dates up to 2026-12-06.

### Prompt 2: the plan

- **Two roles.** The owner (`neondb_owner`) runs migrations. A new
  `stockroom_connector` role, made in a SQL migration, is what the Worker uses.
- **Hyperdrive** in front of the `step-06` branch, query caching off.
- **Branches:** `step-06` for production, `dev-06` for `npm run dev`,
  `step-06-test` for tests.
- **Tools:** `list_orders` (filters, cursor pages, a summary of all matches),
  `get_sales_summary` (by month, product or customer, reusing `LINES` from
  `answer_business_question`), `create_order` (one transaction).
- **Row-level security** forced on every table with an `org_id`, one
  `forTenant(ctx, fn)` helper, the gaps from lesson 19.10, a data matrix and
  a query check.

One fact shaped the whole plan: **on Neon, the owner role has BYPASSRLS**
(it is a member of `neon_superuser`; I checked `pg_roles` on all three
branches). `FORCE ROW LEVEL SECURITY` doesn't stop a BYPASSRLS role, so the
owner must never be the role a request runs as. It also makes the owner the
natural "role that bypasses row-level security" for the query check.

### Prompt 3: Hyperdrive, branches and a least-privilege role

- `db/migrations/0006_connector_role.sql` creates `stockroom_connector`
  with `LOGIN NOBYPASSRLS` and no password, and grants it only
  `SELECT, INSERT, UPDATE, DELETE` on the five business tables and `SELECT`
  on `staging.flat_sales`.
- `npm run db:connector -- --db=<branch>` sets its password from
  `.dev.vars` (`CONNECTOR_PASSWORD_DEV`, `_STEP06`, `_TEST`; one random
  192-bit password per branch, generated locally, never printed) and then
  signs in as the role to prove `rolbypassrls = false`.
  - I first tried sending a SCRAM hash instead of the password, so the
    plaintext never left the machine. Neon refused it ("Neon only supports
    being given plaintext passwords"): its control plane intercepts
    `ALTER ROLE ... PASSWORD`, needs the plaintext to check its strength, and
    stores the hash itself. So the password is sent once, over the
    TLS connection, as a literal quoted by `pg`'s `escapeLiteral`.
- **Hyperdrive config** `learn-mcp-step-06` (id `b95166ed71a24f1482245e99a3e08b6a`):
  origin is the `step-06` branch's **direct** host (not `-pooler`: Hyperdrive
  is the pool, and putting it in front of Neon's pooler stacks two poolers),
  database `neondb`, user `stockroom_connector`, created with
  `--caching-disabled`. The password was passed to Wrangler by a small Node
  launcher reading `.dev.vars`, so it never appeared in a command or in the
  output. `npm run check:hyperdrive` re-checks the user, host and caching.
- `wrangler.jsonc` binds it as `HYPERDRIVE`, and `DATABASE_URL` is gone from
  the Worker's secrets: **the Worker holds no connection string.**
- **Locally**, `npm run dev` runs `scripts/dev.ts`, which builds the
  connector's connection string for `dev-06` in memory and hands it to
  Wrangler as `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`
  (Wrangler reads that only from the environment, not from `.dev.vars`). The
  tests do the same for `step-06-test` in `vitest.config.ts`.
- **Test:** `test/least-privilege.test.ts` reads `rolbypassrls` (and
  `rolsuper`, `rolcreaterole`, `rolcreatedb`, role memberships, owned tables,
  grants) and fails if any is wrong. It also signs in through the
  `HYPERDRIVE` binding and checks `current_user` is the connector, and tries
  `CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`, `DISABLE ROW LEVEL SECURITY`
  and `DROP POLICY` as the connector (each must fail with 42501).

**What pooling changes.** A Worker can't keep a database connection between
requests, so every tool call opens one. Straight to Neon, that is a TCP + TLS
+ SCRAM handshake per call (several round trips across the internet, often
100 ms or more) and one Postgres backend per concurrent request, which runs
into Neon's connection limit under load. With Hyperdrive the Worker's
"connection" goes to Hyperdrive in the same Cloudflare location, which hands
the transaction a connection from a warm pool it keeps next to Neon. The
handshake cost is paid once by the pool, not per call, and Neon sees a small,
steady number of connections however many requests arrive. The pool works in
**transaction mode**: a connection belongs to one transaction, then goes back
to the pool, possibly to another company's request next. That is exactly why
the company is set with `set_config(..., true)` (transaction-local) and never
with a session-wide `SET`.

**Why query caching is off.** Hyperdrive can cache the results of read
queries, keyed on the SQL text and its parameters. Our queries take the
company as `$1`, but row-level security reads it from `app.tenant_id`, which
forTenant sets in an earlier statement. A cache that doesn't see that
setting could return company A's cached result for company B's identical
query, for example any `SELECT ... FROM orders LIMIT 20` that relied on the
policy alone (book lesson 19.9 and 19.10). Fresh data per company matters
more here than the saved round trip.

### Prompt 4: list and summary tools

- `list_orders`: filters (`from`, `to`, `customer` name or email contains,
  `product` name contains), newest first, `limit` 1 to 50 (default 20), and an
  opaque `cursor`. Every page also returns `matching`: the count, revenue and
  date span of ALL matching orders, so "how many" and "how much" need one call.
  - **Keyset (cursor) pagination, not OFFSET**: the cursor holds the last
    order's date and ID, and the next page asks for rows "before" that pair.
    New orders can't shift later pages, and Postgres seeks with the
    `(org_id, ordered_on)` index instead of counting past skipped rows.
  - `%` and `_` in a filter are escaped, so they match themselves.
  - A forged cursor can only skip rows inside the caller's own company; it is
    refused with "call again without a cursor".
- `get_sales_summary`: `group_by` month, product or customer; totals per
  group, each group's share, and the grand totals; at most 36 groups (the
  latest months, or the top products or customers), with `totalGroups` saying
  how many exist. It builds on the exported `LINES` query from
  `answer_business_question`, so both tools count a sale the same way.

### Prompt 5: create_order

- Input: `customer_email` (an existing customer), optional `ordered_on`
  (not in the future), 1 to 20 `lines` of product name and quantity (1 to
  10,000, each product once). Strict schema: a stray `org_id` or `unit_price`
  is rejected.
- One read-write `forTenant` transaction: find the customer, find the
  products, take a per-company advisory lock, pick the next `SO-` number,
  insert the header, insert all lines in one statement that copies
  `products.list_price` into `order_items.unit_price`, check every line
  landed, commit. Any error rolls everything back.
- Recoverable errors: unknown customer, unknown product (with the product
  names the model may use), date in the future, plus Zod's validation
  messages. "Nothing was saved" whenever it fails.
- Annotations: `readOnlyHint: false`, `destructiveHint: false` (it adds,
  never changes or removes), `idempotentHint: false` (a retry makes a second
  order), `openWorldHint: false`.

### Prompt 6: row-level security

See [the planted bugs](#which-check-caught-which-planted-bug) and the SQL below.

### Prompt 7: deploy

See [Deploy and test](#deploy-and-test).

## SQL, statement by statement

### `db/migrations/0006_connector_role.sql`

| Statement | What it does and why |
| --- | --- |
| `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN CREATE ROLE stockroom_connector LOGIN NOBYPASSRLS; END IF; END $$;` | Creates the Worker's role if the branch doesn't have it yet. `LOGIN` lets it sign in; `NOBYPASSRLS` means row-level security always applies to it. Roles live on the whole branch, not in a schema, so the test run (which drops and rebuilds the schemas) would hit "role already exists" without the `IF NOT EXISTS` check. It has no password here because this file is committed; a LOGIN role without a password can't sign in, so a forgotten password fails closed. Made in SQL, not the Neon console, because console-made roles join `neon_superuser` and get BYPASSRLS. |
| `ALTER ROLE stockroom_connector NOBYPASSRLS;` | Also forces NOBYPASSRLS on a role that already existed, whatever it had before. |
| `REVOKE CREATE ON SCHEMA public FROM PUBLIC;` | Nobody but the schema's owner may create tables in `public`. Postgres 15+ already does this; repeating it keeps it true anywhere. |
| `GRANT USAGE ON SCHEMA public TO stockroom_connector;` and the same for `staging` | Lets the role look up names in the two schemas. Grants no right on any table by itself. |
| `GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_connector;` | Read and write rows of the five business tables. Deliberately not `TRUNCATE`, `REFERENCES` or `TRIGGER`; altering or dropping needs ownership, which it doesn't have. |
| `GRANT SELECT ON staging.flat_sales TO stockroom_connector;` | Read-only access to the old spreadsheet, which `compare_designs` reads. The other staging tables and `schema_migrations` get nothing. |

No grant on the identity sequences was needed: inserting into a
`GENERATED ALWAYS AS IDENTITY` column draws from its sequence without a
separate `USAGE` grant (the create_order tests prove it).

### `db/migrations/0007_row_level_security.sql`

| Statement | What it does and why |
| --- | --- |
| `ALTER TABLE customers ENABLE ROW LEVEL SECURITY;` | Turns the table's policies on. With RLS enabled and no policy, nobody but a bypassing role sees anything. |
| `ALTER TABLE customers FORCE ROW LEVEL SECURITY;` | Applies the policies to the table's owner too (otherwise the owner skips them silently). On Neon the owner still skips them through BYPASSRLS, which is why the Worker never connects as the owner. |
| `CREATE POLICY tenant_isolation ON customers FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));` | The rule. `FOR ALL`: SELECT, INSERT, UPDATE and DELETE. `TO PUBLIC`: every role, present and future, not only the connector. `USING`: which existing rows a statement may see, update or delete. `WITH CHECK`: which rows an INSERT or UPDATE may leave behind, so nobody can write or move a row into another company. `current_setting(..., true)` returns NULL when the company was never set, and `org_id = NULL` is never true, so no company means no rows (fail closed). After a transaction that set it ends, it reads `''`, and every `org_id` is checked to be non-empty, so that fails closed too. |
| The same three statements for `categories`, `products`, `orders`, `order_items`, `staging.flat_sales`, `staging.sales_1nf`, `staging.orders_2nf`, `staging.products_2nf`, `staging.order_lines_2nf` | Every table with an `org_id`, including the step 5 staging tables: only `flat_sales` is readable today, but a grant added later must not expose another company's rows. |
| `REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, CURRENT_USER, stockroom_connector;` (and `staging`) | Row-level security doesn't apply to `TRUNCATE`, which empties every company's rows at once. Taken from everyone, including the owner (`CURRENT_USER` while migrating), which otherwise holds every right on its own tables. |
| `REVOKE EXECUTE ON FUNCTION copy_demo_company(text) FROM PUBLIC;` | Postgres lets every role run a new function by default. `copy_demo_company` writes into whichever company its argument names, so only the owner's seed script may call it. |
| `ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;` | Every function the owner creates from now on also starts with nobody allowed to run it, so a future `SECURITY DEFINER` function (which runs with its owner's rights, BYPASSRLS included) can't be reached by the connector by accident. |

### Statements in the Worker and scripts

| Where | Statement | What it does and why |
| --- | --- | --- |
| `forTenant` | `BEGIN READ ONLY` / `BEGIN` | One transaction per tool call. Read tools use READ ONLY, so Postgres refuses any write even if a query is wrong; `create_order` uses a normal one. |
| `forTenant`, seed, tests | `SELECT set_config('app.tenant_id', $1, true)` | Sets the company from the verified token, as a parameter (never pasted into SQL), for this transaction only (`true` = local). It ends at COMMIT or ROLLBACK, so a pooled connection never carries a company into the next request. |
| `forTenant` | `COMMIT` / `ROLLBACK` | All of the tool's work is kept, or none of it. |
| `list_orders` | `WITH matching AS (SELECT ... FROM orders JOIN customers ... WHERE o.org_id = $1 AND ($2::date IS NULL OR o.ordered_on >= $2::date) AND ... ILIKE ... AND ($5::text IS NULL OR EXISTS (...)))` | The orders that match the filters. `$n IS NULL OR ...` makes each filter optional with one fixed, reviewable query. The product filter uses `EXISTS` so an order with two matching lines still counts once. |
| `list_orders` | `SELECT ... count(i.product_id), sum(i.quantity), round(sum(i.quantity * i.unit_price), 2) ... LEFT JOIN order_items ... WHERE $6::date IS NULL OR (m.ordered_on, m.order_id) < ($6::date, $7::int) ... ORDER BY m.ordered_on DESC, m.order_id DESC LIMIT $8` | One page with each order's lines, units and total. The row comparison `(date, id) < (cursor date, cursor id)` is keyset pagination; `order_id` breaks ties between orders on the same day. `LIMIT` is page size + 1 to know whether another page exists. |
| `list_orders` | `SELECT count(DISTINCT m.order_id), round(sum(...), 2), min(...), max(...) FROM matching ...` | The summary of all matches across pages. `DISTINCT` because the join repeats an order once per line. |
| `get_sales_summary` | `${LINES} SELECT to_char(date_trunc('month', ordered_on), 'YYYY-MM') AS key, count(DISTINCT order_id), sum(quantity), round(sum(amount), 2), (count(*) OVER ())::int AS total_groups FROM lines GROUP BY 1 ORDER BY 1 DESC LIMIT $4` | Revenue per month. `count(*) OVER ()` runs after grouping and before `LIMIT`, so it counts all the groups, telling the model how many were left out. Newest first so the limit keeps the latest months; reversed in code. The product and customer versions join `products` or `customers` on `org_id = $1` and order by revenue. |
| `get_sales_summary` | `${LINES} SELECT count(DISTINCT order_id), sum(quantity), sum(amount) FROM lines` | Grand totals from the lines themselves: adding up product groups would count a three-product order three times. |
| `create_order` | `SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = $2` | Finds the customer. Another company's customer is invisible (policy plus filter), so the "not found" answer can't tell "doesn't exist" from "belongs to someone else". |
| `create_order` | `SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])` | Finds all the order's products in one query, case-insensitively. |
| `create_order` | `SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 25` | Only when a product is unknown: the names the model may use instead, from this company only. |
| `create_order` | `SELECT pg_advisory_xact_lock(hashtext('create_order:' || $1))` | A lock per company, held until COMMIT or ROLLBACK, so two orders created at the same moment take turns choosing the next order number. Other companies don't wait. |
| `create_order` | `SELECT 'SO-' \|\| (coalesce(max(substring(order_ref FROM 4)::bigint), 10000) + 1) FROM orders WHERE org_id = $1 AND order_ref ~ '^SO-[0-9]{1,12}$'` | The next number in the company's `SO-` series (SO-10001 for a company with none). The regex skips refs in other formats so the cast can't fail. |
| `create_order` | `INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ($1, $2, $3, $4) RETURNING order_id` | The order header. `org_id` is the token's company; WITH CHECK would refuse any other. |
| `create_order` | `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) SELECT $1, $2, p.product_id, l.quantity, p.list_price FROM unnest($3::int[], $4::int[]) AS l(product_id, quantity) JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id RETURNING ...` | All lines in one statement. `unnest` turns the two arrays into rows; the join copies today's `list_price` into `unit_price` inside the database, at the moment of sale. If fewer lines come back than were asked for, the code throws and the header is rolled back too. |
| `db:connector` | `ALTER ROLE stockroom_connector PASSWORD '<quoted>'` | Sets the role's password on one branch. `ALTER ROLE` can't take a `$1` parameter, so the value is quoted with `escapeLiteral`. |
| `db:connector` | `SELECT current_user, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user` | Signed in as the connector: proves the password works and the role can't bypass the policies. |

## Which check caught which planted bug

Each bug was planted on the test branch only, the three test files that
matter were run (`test/data-matrix.test.ts`, `test/query-check.test.ts`,
`test/least-privilege.test.ts`), and the bug was removed before anything
reached `dev-06` or `step-06`.

| Planted bug | Data matrix | Query check (owner, BYPASSRLS) | Catalog test | Why |
| --- | --- | --- | --- | --- |
| **1. `WITH CHECK (true)` on the `orders` policy** | **Caught**: "INSERT of a row for company B into orders: it succeeded" (expected 42501) | passed | **Caught**: `with_check` was `true`, not the company rule | `USING` still hid B's rows, so every read looked right. Only a WRITE for another company shows it, and the matrix tries one on every table. (A policy with no `WITH CHECK` at all would NOT leak: Postgres then checks new rows with `USING`. `true` is the dangerous one.) |
| **2. A query outside `forTenant`** (`list_orders` ran its summary on its own connection) | **Caught** by the positive control: company A's `list_orders` said 0 orders and revenue 0, expected 360 and 4,190,840 | passed | passed | Outside forTenant no company is set, so row-level security fails closed: the query sees nothing rather than everything. The leak turns into a wrong (empty) answer, which only a check of A's own totals notices. The query check passed because both of its paths ran that query through the same Hyperdrive connection. |
| **3. A query with no `org_id` in its WHERE** (`list_orders`: `WHERE $1::text IS NOT NULL`) | passed: all 37 cells green | **Caught** on all three `list_orders` calls: 1,800 orders (every company on the test branch) instead of 360, with B's `[company-B-only]` customers in the page | passed | Row-level security still hid B's rows from the connector, so the matrix couldn't see the bug. Only by running the same tool with the policies out of the way (the owner role, BYPASSRLS on Neon) does the missing filter show. |

So each check covers a different failure: the data matrix catches a policy
that lets a write through and a query that lost its company; the query check
catches a query that relies on row-level security alone; the catalog test
catches a policy whose text drifted. Keeping both guards (the policy AND the
`org_id` filter) means one bug never leaks on its own, and the query check is
what proves the second guard is still there.

## Test results

12 test files, 180 tests, all run against the real `step-06-test` branch:
the tools as `stockroom_connector` through the `HYPERDRIVE` binding, setup
and the query check as the owner.

- **Full run with the final logic: 180 of 180 passed** (12 of 12 files).
- After that run I added three things for flaky local connections (see
  below): one retry in `forTenant`, a connect retry for the tests' own
  clients, and Vitest ignoring the known `pg-cloudflare` close race. The next
  two full runs passed 178 and 177 of 180. **Every failure in them was
  "the sales database didn't respond"** (a connection that timed out); none
  was a wrong answer, a leak or a failed isolation check.
- Cause, measured: from this machine, 40 plain Node connections (no Workers
  runtime at all) to Neon failed with `ETIMEDOUT` 3 times on the pooled host
  and 11 times on the direct host. It is the network between WSL and Neon's
  us-east-2, not the code. The deployed Worker doesn't take that path: it
  reaches Neon through Hyperdrive's warm pool inside Cloudflare.
- What I changed because of it:
  - Local runs (tests and `npm run dev`) use Neon's **pooled** host, which
    failed far less; the deployed Hyperdrive config keeps the **direct** host.
  - `forTenant` retries a transaction **once** when the connection itself
    fails (never for a Postgres error, and never if COMMIT was already sent,
    when it can't know whether the order was saved). That is good behaviour
    in production too (lesson 19.17).
  - Vitest ignores exactly one known error: `pg-cloudflare` 1.4.1 rejecting
    "This socket has been closed" after `client.end()`, once `pg` has
    removed its listener. Any other unhandled error still fails the run.

If a local run fails only with "didn't respond", run it again; on a steadier
connection it should pass.

## Deploy and test

- Migrations 0006 and 0007 applied to `dev-06` and `step-06`; the connector
  password set on both, and on `step-06-test` by every test run. On both
  branches: 10 of 10 tenant tables forced, 10 policies, connector
  `rolbypassrls = false`.
- A new `BETTER_AUTH_SECRET` for the deployed Worker (generated, piped into
  `wrangler secret put`, never printed; different from the local one).
- `npx wrangler deploy`: version `d3c7d236-abeb-4285-8338-852c9802c190`,
  bindings `AUTH_DB` (D1 `learn-mcp-step-06-auth`), `HYPERDRIVE`
  (`b95166ed71a24f1482245e99a3e08b6a`), `BETTER_AUTH_URL`. No database secret.
- Live checks: `POST /mcp` without a token answers 401 with
  `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="sales"`;
  the discovery documents answer 200 (they gave 404 for the first few
  seconds after the first deploy, while the new Worker went live).

### Try it

Connect `https://learn-mcp-step-06.fazilat-jahan.workers.dev/mcp` in Claude
and ChatGPT, sign up and create a company. The step-06 sign-in database is new, so this
is a new company with no sales yet. Copy the demo data into it:

```bash
npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
npm run db:seed -- --org=<your organization ID> --db=step06
```

Then try:

1. "List my 10 most recent orders." Then: "Show me the next page."
2. "How many orders did Al-Madina Mart place, and what did they spend in total?"
3. "List the orders from November 2026 that included Basmati Rice."
4. "Summarize my sales by month for 2026, then show my top 5 products and top 5 customers."
5. "Create an order for orders@almadina-mart.example: 3 Basmati Rice 5kg and 10 White Sugar 1kg, dated today." (The client should ask you to confirm first.) Then: "Show my latest order."
6. Recovery: "Create an order for nobody@nowhere.example for 1 Chana Daal 1kg." and "Order 2 Caviar for orders@almadina-mart.example." Each should get a clear error, and nothing is saved.

### Confirming the requests went through Hyperdrive

- **Cloudflare dashboard > Storage & Databases > Hyperdrive > learn-mcp-step-06 > Metrics**: queries and connections appear while you use the tools. Caching should show nothing cached (caching is off).
- `npm run check:hyperdrive`: the config's user is `stockroom_connector`, the host is the direct `step-06` host, and caching is disabled.
- **Neon console > step-06 branch > Monitoring**: the connection count stays small and steady however many tool calls you make (Hyperdrive's pool), and the connections belong to `stockroom_connector`.
- The Worker has no `DATABASE_URL` and no other database secret (`npx wrangler secret list` shows only `BETTER_AUTH_SECRET`), so there is no other way for it to reach Neon.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | claude.ai listing the 10 most recent orders with `list_orders`, then the next page (orders 11 to 20) using the cursor |
| `claude-2.png` | claude.ai creating an order with `create_order`, which saved it as SO-10361 |
| `chatgpt.png` | ChatGPT paging through orders: orders 1 to 10, then page 2 |
| `chatgpt-2.png` | ChatGPT creating an order with `create_order`, which saved it as SO-10362 |

SO-10361 and SO-10362 are identical orders (same customer, products and
quantities), one made from Claude and one from ChatGPT. The second call
didn't recognise the first: it created a new order with the next number.
That is what `idempotentHint: false` on `create_order` means. Calling it
again with the same arguments makes another order, so a client must not
retry it blindly, and the model should confirm with the user before each call.

## Practice questions

not attempted yet.

## Reflection

- **What I learned:** Row-level security makes the database itself keep companies apart: every business table forces a policy on app.tenant_id, set per transaction by one forTenant helper, and the Worker connects only as a connector role without BYPASSRLS, through Hyperdrive with caching off. RLS is a second wall, not the first: a query without org_id still needs its own check, as the third planted bug showed.
- **What was hard, and how I got past it:** Neon's owner role bypasses row-level security even when it is forced, so the server must never connect as it. My WSL connection to Neon kept timing out, which I improved by making WSL prefer IPv4.
- **What I will learn next on my own:** How step 7 routes each company to its own context and keeps one tenant per request, and when a big customer should get a dedicated database.
