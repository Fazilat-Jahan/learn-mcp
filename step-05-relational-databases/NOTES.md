Live MCP URL: https://learn-mcp-step-05.fazilat-jahan.workers.dev/mcp

# Step 05 notes: Relational databases and normal forms with Neon

## What this step adds

- **Neon Postgres as the business database.** The Worker connects to Neon with `pg` (node-postgres). D1 still holds sign-in data only (Better Auth's tables in `learn-mcp-step-05-auth`).
- **The KV notes are gone.** The four notes tools, the `note://` resources, the `summarize_notes` prompt and the `NOTES` KV binding were removed. The server now serves sales data. The OAuth scope was renamed from `notes` to `sales`, and the sign-in and consent pages now say "sales data".
- **Migrations in `db/migrations/`.** Five numbered SQL files take a messy sales spreadsheet through 1NF, 2NF and 3NF. `npm run db:migrate` applies them and records each one in `schema_migrations`.
- **Three read-only tools:** `describe_schema`, `answer_business_question` and `compare_designs`. Each one only ever reads the signed-in user's company.
- **`list_company_members`** (the admin-only tool from step 4) is unchanged.

## Neon branches and where each connection string lives

| Branch | Used by | Where the string lives |
| --- | --- | --- |
| `step-05` | the deployed Worker | Wrangler secret `DATABASE_URL`, and `STEP05_DATABASE_URL` in `.dev.vars` for `--db=step05` |
| `dev` (from `step-05`) | `npm run dev`, `npm run db:migrate`, `npm run db:seed`, `npm run db:sql` | `DATABASE_URL` in `.dev.vars` |
| `step-05-test` (from `step-05`) | `npm test`, which wipes and rebuilds it on every run | `TEST_DATABASE_URL` in `.dev.vars` |

`.dev.vars` is git-ignored, and no connection string is in any committed file. The scripts print only a branch's host name, never its connection string.

## Commands

```bash
npm run db:migrate                     # apply new migrations to the dev branch
npm run db:migrate -- --db=step05      # ... to the step-05 branch (the deployed one)
npm run db:migrate -- --only=0001      # stop after migration 0001 (to look at one form at a time)
npm run db:seed -- --org=<orgId>       # copy the demo sales into my company (dev branch)
npm run db:seed -- --org=<orgId> --db=step05
npm run db:sql -- db/queries/anomalies.sql          # the three anomalies, rolled back
npm run db:sql -- db/queries/normalized-fixes.sql   # the same three, on the 3NF tables
npm run auth:migrate:local / auth:migrate:remote    # D1 sign-in tables (renamed from db:migrate:*)
npm test                               # 91 tests against the step-05-test branch
```

## Choices made (and why)

- **`pg` (node-postgres) as the driver.** It's the driver Neon recommends with Hyperdrive, which step 6 adds, so the code won't change then. It speaks the normal Postgres protocol over TCP, which Workers support. Neon's HTTP driver would need replacing in step 6.
- **A new connection per tool call, inside `BEGIN READ ONLY`.** A Worker mustn't keep a socket between requests. A read-only transaction means Postgres itself refuses any write, even if a query has a bug. Every `Client` has an `error` listener, so a dropped connection is logged rather than crashing the request. Each tool call has a 10-second connection timeout and a 10-second statement timeout.
- **Only `src/db/client.ts` imports the driver.** Tools receive a small `Database` interface. That's how the failure test can swap in a broken database, and why step 6 (Hyperdrive) only needs to change that one file.
- **Our own migration runner** (`scripts/lib/migrations.ts`, about 70 lines) instead of a library. It runs in Node.js, applies the files in name order, gives each file its own transaction (Postgres can roll back `CREATE TABLE`), records each file with a SHA-256 checksum, refuses to run if an applied file was edited, and holds an advisory lock so two runs can't collide. It needs nothing but `pg`, and you can read it in a few minutes.
- **Tests use a real Postgres, not a mock.** `test/global-setup.ts` drops and rebuilds the `step-05-test` branch from the migrations before every run, so a wrong SQL statement fails the tests. It refuses to run if `TEST_DATABASE_URL` points at the same database as `DATABASE_URL` or `STEP05_DATABASE_URL`.
- **The model never sends SQL.** `answer_business_question` takes an enum of ten names. Each name maps to a fixed, parameterized query in the code. The tool inputs are `strictObject`s (`additionalProperties: false`), so an extra argument such as `sql` or `org_id` is rejected, not ignored.
- **The company always comes from the token.** Every query gets `$1 = identity.orgId`, which comes from the verified token. No tool has a company argument. Row-level security comes in step 6.
- **`secrets.required` in `wrangler.jsonc`** lists `BETTER_AUTH_SECRET` and `DATABASE_URL`. That way `wrangler types` doesn't turn every line of `.dev.vars` (such as `TEST_DATABASE_URL`) into something the Worker can read.
- **No KV namespace was created for step 5.** The notes were removed before the first deploy, so I only removed step 4's namespace ID from the copied config, and step 5 never shared it.
- **Preview URLs off** (`"preview_urls": false` in `wrangler.jsonc`). By default Wrangler gives every uploaded version its own public URL, and each one would be another copy of the server with the same secrets and database.
- **Clear script errors.** `scripts/lib/run.ts` turns an expected mistake (a missing connection string, an edited migration, a bad `--org`) into one `Error: ...` line with exit code 1, instead of a stack trace.
- **A seed function in the database.** Migration `0005` creates `copy_demo_company(target_org)`. Both `npm run db:seed` and the tests call it, so they copy the data the same way.

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing. `customers` holds the businesses a company sells to, `products` what it sells, `orders` each sale, and `order_items` each line of a sale.
- A **row** is one of those things: one customer, one order. A **column** is one fact about it, such as `customers.city` or `orders.ordered_on`.
- A **primary key** names exactly one row. Here every primary key starts with the company: `customers (org_id, customer_id)`, `orders (org_id, order_id)`, and `order_items (org_id, order_id, product_id)`, which means one line per product per order. `customer_id` and the other `_id` columns are surrogate keys. Postgres generates them (`GENERATED ALWAYS AS IDENTITY`), and they never change, unlike an email or a name.
- A **foreign key** says that a column must match a row in another table: `orders (org_id, customer_id)` → `customers`, `products (org_id, category_id)` → `categories`, `order_items (org_id, order_id)` → `orders` and `order_items (org_id, product_id)` → `products`. Because `org_id` is part of every foreign key, the database itself refuses an order line that points at another company's product. `test/schema.test.ts` checks this and gets error `23503`.
- A **unique constraint** stops duplicates that a key doesn't catch: one customer per email per company `(org_id, email)`, one category, product name and order number per company.
- **NOT NULL and CHECK constraints** reject impossible rows: no line with a quantity of 0, no negative price, no upper-case or malformed email, no blank name.

## The flat spreadsheet (migration 0001)

`staging.flat_sales` is the spreadsheet as it arrived: one row per order line. Every row repeats the customer's name, email and city and the product's name, category and price. There are 711 rows for a year of sales (1 Dec 2025 to 29 Nov 2026), and 6 of them hold several products in one cell, for example `Basmati Rice 5kg; Banaspati Ghee 1kg`, with `1850.00; 590.00` and `9; 4`. The data is made with arithmetic (`generate_series` and `%`), not `random()`, so every branch and test run gets the same rows. Some "stories" are built into it:

- **Ayesha General Store** moved from Lahore to Islamabad in June. Rows typed before the move say Lahore, and later rows say Islamabad.
- **Khan Brothers Wholesale** is sometimes typed "Khan Bros." (12 rows out of 55).
- **Clifton Corner Shop** stops ordering in mid-August.
- **Prices change**: Cooking Oil 5L went from 2350 to 2550 on 1 July, and White Sugar 1kg from 165 to 155 on 1 March.

Every SQL statement in `0001_staging_flat_sales.sql`:

1. `CREATE SCHEMA IF NOT EXISTS staging`: a separate namespace for the raw and in-between tables, so `public` holds only the final design.
2. `CREATE TABLE staging.flat_sales (...)`: the spreadsheet's columns. `row_no` is only a row number, because the sheet has no real key (an order appears on several rows). Product, category, price and quantity are `text`, because a cell may hold a list. `org_id` says which company sent the sheet.
3. `COMMENT ON TABLE ...`: stores a description in the database.
4. `INSERT INTO staging.flat_sales ... WITH ... SELECT ...`: generates the year. `customer_list` and `product_list` are inline `VALUES` tables. `numbered_orders` makes 360 orders, spaced evenly through the year (`(i - 1) * 365 / 360` days after 1 Dec), each with a customer and 1 to 3 lines. `sales_orders` moves Clifton Corner Shop's orders after 15 August to another customer. `sales_lines` makes one row per line with `generate_series(0, line_count - 1)`. It picks products at offsets 0, 3 and 6, which never collide modulo 10, applies the city move, the "Khan Bros." typos and the price changes, and computes the quantity. The first `SELECT` writes one row per line. The `UNION ALL` part writes every 40th multi-line order as ONE row, joining its values with `string_agg(..., '; ' ORDER BY l)`.

### The three anomalies (prompt 4)

File: `db/queries/anomalies.sql`. Everything runs in one transaction, and the file ends with `ROLLBACK`, so nothing changes. I predicted each result first, then ran it on the dev branch.

| # | Query | Predicted | Actual |
| --- | --- | --- | --- |
| 1 | `SELECT customer_email, customer_city, count(*), min(order_date), max(order_date) ... WHERE customer_email = 'ayesha@...' GROUP BY customer_email, customer_city` | two cities | Lahore 27 rows (2025-12-01 to 2026-05-25), Islamabad 28 rows (2026-06-11 to 2026-11-21) |
| 1b | `UPDATE ... SET customer_city = 'Islamabad' WHERE row_no = (SELECT min(row_no) ...)`, then the count again | still two cities | `UPDATE: 1 row`, then Islamabad 29, Lahore 26: fixing one row leaves 26 wrong ones |
| 1c | `SELECT customer_email, customer_name, count(*) ... WHERE customer_email = 'buying@khanbros.example'` | two spellings | "Khan Brothers Wholesale" 43, "Khan Bros." 12 |
| 2 | a `DO` block that tries `INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price) VALUES (..., 'Green Tea 250g', ...)` and catches `not_null_violation` into a temp table | refused | `null value in column "order_ref" ... violates not-null constraint`: a product with no sale can't be recorded without a fake order |
| 3 | `SELECT count(*), min(customer_name), min(customer_city) ... WHERE customer_email = 'corner@...'`, then `DELETE` those rows, then the same `SELECT` | the customer disappears | 37 rows, "Clifton Corner Shop", Karachi, then `DELETE: 37 rows`, then 0 rows, name and city `null` |

- **Update anomaly:** the same fact (a city, a name) is stored on many rows, so changing it means changing every copy. Miss one, and the data contradicts itself.
- **Insert anomaly:** you can't record one fact (a new product) without inventing another (an order).
- **Delete anomaly:** removing one fact (the orders) also removes another (that the customer exists, with their city).

The other statements in that file: `BEGIN` starts the transaction. `CREATE TEMP TABLE demo_result (...) ON COMMIT DROP` is a scratch table that disappears with the transaction. The `DO $$ ... EXCEPTION WHEN not_null_violation ... $$` block runs the failing insert and records the error message (`SQLERRM`) instead of stopping the file. `ROLLBACK` undoes everything.

`db/queries/normalized-fixes.sql` repeats the three cases on the 3NF tables, also rolled back. Moving Ayesha is ONE `UPDATE customers ...` row, and all 28 of her orders show the new city. Green Tea is one `INSERT INTO products` with `times_sold = 0`. `DELETE FROM orders` for Clifton Corner Shop removes 19 orders (and, through `ON DELETE CASCADE`, their lines), but the customer row is still there with `orders_left = 0`.

## Normalizing, one form at a time (prompt 5)

### First normal form (migration 0002)

- **Rule:** every cell holds one value, and every row can be identified by a key.
- **What breaks it:** `product_name`, `category`, `unit_price` and `quantity` in the 6 list rows. And price and quantity are text, so you can't sum them.
- **Fix:** split each list into one row per product, with real types. The key becomes `(org_id, order_ref, product_name)`.

Statements:
1. `CREATE TABLE staging.sales_1nf (...)`: the same columns, with `unit_price numeric(10, 2)` and `quantity integer`, `NOT NULL` everywhere, and `PRIMARY KEY (org_id, order_ref, product_name)`.
2. `INSERT INTO staging.sales_1nf ... FROM staging.flat_sales AS f CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ';'), ...) AS cell (...)`: `string_to_array` splits each cell on `;`. `unnest` with four arrays walks them side by side (first product with first category, price and quantity). `LATERAL` runs it once per spreadsheet row. `trim(...)` removes the spaces and `::numeric(10, 2)` / `::integer` convert the text. If one row's lists had different lengths, `unnest` would fill in `NULL`, `NOT NULL` would reject it, and the migration would roll back.

Result: 711 rows become 720 one-product rows.

### Second normal form (migration 0003)

- **Rule:** 1NF, and every non-key column depends on the WHOLE key, not part of it.
- **What breaks it:** with key `(org_id, order_ref, product_name)`, the columns `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_ref)`, because they are facts about the order. `category` depends only on `(org_id, product_name)`, a fact about the product. `quantity` and `unit_price` need the whole key. The price is not a product fact, because the same product sold at different prices during the year.
- **Fix:** one table per part of the key.

Statements:
1. `CREATE TABLE staging.orders_2nf (...)` with `PRIMARY KEY (org_id, order_ref)`.
2. `INSERT ... SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city FROM staging.sales_1nf`: one row per order. If two lines of one order disagreed about the customer, `DISTINCT` would keep both, the primary key would reject the second, and the migration would stop. The data would be proving the dependency wrong.
3. `CREATE TABLE staging.products_2nf (...)` with `PRIMARY KEY (org_id, product_name)`.
4. `INSERT ... SELECT DISTINCT org_id, product_name, category ...`: one row per product.
5. `CREATE TABLE staging.order_lines_2nf (...)`: key `(org_id, order_ref, product_name)` with `quantity` and `unit_price`, and foreign keys `(org_id, order_ref)` → `orders_2nf` and `(org_id, product_name)` → `products_2nf`.
6. `INSERT ... SELECT org_id, order_ref, product_name, quantity, unit_price FROM staging.sales_1nf`: the lines.

Result: 360 orders, 10 products, 720 lines.

### Third normal form (migration 0004): the final tables

- **Rule:** 2NF, and no non-key column depends on another non-key column (no transitive dependency).
- **What breaks it:** in `orders_2nf`, `order_ref → customer_email → customer_name, customer_city`. Name and city are facts about the customer, reached through the email, so they repeat on every order and can disagree. That's exactly the two-cities problem.
- `products_2nf` (`product_name → category`) has no transitive dependency, so strictly it is already in 3NF. I still gave categories their own table, so a category is one fact stored once: it can exist before its first product, and renaming it is one `UPDATE`.

Statements:
1. `CREATE TABLE customers (...)`: `customer_id integer GENERATED ALWAYS AS IDENTITY` (a surrogate key, because an email can change). Also `PRIMARY KEY (org_id, customer_id)`, `UNIQUE (org_id, email)`, and CHECKs: `org_id <> ''`, a name and city of 1 to 200 or 100 characters, and an email that matches `^[^@\s]+@[^@\s]+$` and is lower-case.
2. `CREATE TABLE categories (...)`: key `(org_id, category_id)` and `UNIQUE (org_id, name)`.
3. `CREATE TABLE products (...)`: key `(org_id, product_id)`, `UNIQUE (org_id, name)`, `list_price numeric(10, 2) CHECK (list_price >= 0)`, and foreign key `(org_id, category_id)` → `categories`.
4. `CREATE TABLE orders (...)`: key `(org_id, order_id)`, `order_ref` (the human order number) `UNIQUE (org_id, order_ref)`, foreign key `(org_id, customer_id)` → `customers`, and `ordered_on date NOT NULL`.
5. `CREATE TABLE order_items (...)`: key `(org_id, order_id, product_id)`, `quantity CHECK (> 0)` and `unit_price CHECK (>= 0)`. The foreign key to `orders` has `ON DELETE CASCADE` (a line means nothing without its order). The foreign key to `products` has no cascade, so a product that has been sold can't be deleted.
6. Four `CREATE INDEX` statements on `products (org_id, category_id)`, `orders (org_id, customer_id)`, `orders (org_id, ordered_on)` and `order_items (org_id, product_id)`. Postgres indexes primary keys and unique columns automatically, but not foreign keys, and these columns drive the tools' joins and date filters.
7. `COMMENT ON TABLE` and `COMMENT ON COLUMN`: descriptions stored in the database, which `describe_schema` reads back.
8. `INSERT INTO customers ... SELECT org_id, mode() WITHIN GROUP (ORDER BY customer_name), customer_email, (array_agg(customer_city ORDER BY order_date DESC, order_ref DESC))[1] FROM staging.orders_2nf GROUP BY org_id, customer_email`: one customer per email. The **name** is the most common spelling (`mode()`), because a typo is rarer than the real name. The **city** is the one on the most recent order (`array_agg ... ORDER BY ... DESC` and take element `[1]`), because a city changes when a business moves. So Ayesha General Store is in Islamabad, and Khan Brothers Wholesale keeps its full name.
9. `INSERT INTO categories ... SELECT DISTINCT org_id, category FROM staging.products_2nf`.
10. `INSERT INTO products ... SELECT p.org_id, c.category_id, p.product_name, (SELECT l.unit_price ... ORDER BY o.order_date DESC LIMIT 1) ...`: the join to `categories` finds the new `category_id` by name. The subquery sets today's list price to the price on the product's most recent sale.
11. `INSERT INTO orders ... JOIN customers ON ... cu.email = o.customer_email`: finds each order's new `customer_id` by email.
12. `INSERT INTO order_items ... JOIN orders ON order_ref ... JOIN products ON name`: finds the new order and product IDs by their natural keys.

Result for the demo company: 12 customers, 7 categories, 10 products, 360 orders and 720 order items. Total revenue is PKR 4,190,840.00 both in `order_items` and in the spreadsheet once its list cells are split, so nothing was lost (checked in `test/schema.test.ts`).

### `unit_price` on `order_items`: a copy kept on purpose

3NF says to store each fact once, and `products.list_price` already holds a price. But `order_items.unit_price` is a different fact: **the price this customer paid on that day**. Cooking Oil went up from 2350 to 2550 in July. If the order lines read the product's current price, every invoice before July would silently change, and last year's revenue with it. So the price is copied onto the line when the sale happens, and it never changes after that (book lesson 19.5, "when to keep a copy on purpose"). The `price_changes` question and the `product_catalog` comparison both show this.

### Migration 0005: `copy_demo_company(target_org)`

A PL/pgSQL function that copies the demo company (`org_demo_stockroom`) into another company:

1. `RAISE EXCEPTION` if the target is empty or is the demo company itself.
2. `IF EXISTS (SELECT 1 FROM customers WHERE org_id = target_org) THEN RETURN 0`: a company that already has data is skipped, so it's safe to run twice.
3. `INSERT INTO staging.flat_sales ... SELECT target_org, ... WHERE org_id = demo`: the spreadsheet too, so `compare_designs` works for the company.
4. `INSERT INTO categories` and `INSERT INTO customers`: copied with new IDs.
5. `INSERT INTO products ... JOIN categories AS dc ... JOIN categories AS tc ON tc.name = dc.name`: maps each demo category to the target company's category of the same name.
6. `INSERT INTO orders ...`: maps customers by email. `GET DIAGNOSTICS copied_orders = ROW_COUNT` counts them.
7. `INSERT INTO order_items ...`: maps orders by `order_ref` and products by name.
8. `RETURN copied_orders`, then `COMMENT ON FUNCTION`.

It runs inside the caller's transaction, so if it fails part-way, nothing is copied.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email "UNIQUE (org_id, email)"
        text city "current city"
    }
    categories {
        text org_id PK
        integer category_id PK
        text name "UNIQUE (org_id, name)"
    }
    products {
        text org_id PK
        integer product_id PK
        integer category_id FK "(org_id, category_id)"
        text name "UNIQUE (org_id, name)"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        integer order_id PK
        text order_ref "UNIQUE (org_id, order_ref)"
        integer customer_id FK "(org_id, customer_id)"
        date ordered_on
    }
    order_items {
        text org_id PK
        integer order_id PK "FK (org_id, order_id)"
        integer product_id PK "FK (org_id, product_id)"
        integer quantity "CHECK > 0"
        numeric unit_price "price paid, copied on purpose"
    }
```

## The three tools and their SQL (prompt 6)

Every query runs in a `READ ONLY` transaction with the company as `$1`, from the verified token. Values always go in as parameters (`$1`, `$2`, ...), never pasted into the SQL text.

### `describe_schema` (optional `table`: one of the five)

1. `SELECT c.relname, obj_description(c.oid, 'pg_class') FROM pg_class ... WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname = ANY($1::text[])`: each table and its comment, from Postgres's own catalog, so the answer always matches the real schema.
2. `SELECT ..., format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, col_description(...) FROM pg_attribute ... WHERE attnum > 0 AND NOT attisdropped`: each column's name, full type (such as `numeric(10,2)`), nullability and comment. `attnum > 0` skips system columns.
3. `SELECT ..., con.contype, ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY ...), ref.relname, ..., pg_get_constraintdef(con.oid) FROM pg_constraint ... WHERE contype IN ('p','f','u','c')`: primary keys, foreign keys, unique and CHECK constraints. `conkey` and `confkey` are arrays of column numbers, and the subqueries turn them into names in key order.
4. `SELECT 'customers' AS table, count(*)::int FROM customers WHERE org_id = $1 UNION ALL ...`: row counts for the caller's company only. The table names are fixed text in the code, never input.

### `answer_business_question` (`question` enum, optional `from` and `to` dates, `limit` 1 to 25)

All but one query start from the same CTE. `WITH lines AS (SELECT ... i.quantity * i.unit_price AS amount FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = $1 AND ($2::date IS NULL OR o.ordered_on >= $2::date) AND ($3::date IS NULL OR o.ordered_on <= $3::date))` gives the caller's order lines in the date range. A missing date means no limit on that side. The joins include `org_id` on both sides.

1. **monthly_revenue:** `GROUP BY to_char(date_trunc('month', ordered_on), 'YYYY-MM')` with `count(DISTINCT order_id)` and `round(sum(amount), 2)`.
2. **top_products:** joins `products` and `categories`, `sum(quantity)`, `sum(amount)`, `ORDER BY revenue DESC, product LIMIT $4`. The second sort key makes ties come out in the same order every time.
3. **top_customers:** joins `customers`, counts orders and sums revenue, `LIMIT $4`.
4. **revenue_by_category:** per category, plus `share_pct = 100 * sum(amount) / sum(sum(amount)) OVER ()`, a window over all the groups' totals.
5. **revenue_by_city:** groups by the customer's current city, counting distinct customers and orders.
6. **average_order_value:** a second CTE, `totals`, sums each order. Then `count(*)`, `sum`, `avg` and `max` over the orders, with `coalesce(..., 0)` so a company with no sales gets zeros instead of nulls.
7. **repeat_customers:** `HAVING count(DISTINCT order_id) >= 2`, with the first and last order dates.
8. **inactive_customers:** `customers LEFT JOIN orders` (`LEFT`, so a customer who never ordered still appears) `WHERE NOT EXISTS (an order BETWEEN $2 AND $3)`. If no dates are given, the code uses the 90 days up to today. `ORDER BY last_order NULLS FIRST`.
9. **price_changes:** `HAVING count(DISTINCT unit_price) > 1`, with the lowest and highest price paid and today's `list_price`.
10. **largest_orders:** groups by order, sums the amount, `ORDER BY total DESC LIMIT $4`.

Sums are cast to `float8` and counts to `int`, so the JSON has numbers. Postgres sends `numeric` and `bigint` values as strings. Dates leave the database as text (`to_char(..., 'YYYY-MM-DD')`), so no time zone can shift them.

### `compare_designs` (`question`: customer_cities, revenue_by_city, product_catalog, units_by_product)

Each comparison runs three queries: the spreadsheet way, the normalized way (both return `key, value` text, so they can be compared row by row) and an anomaly query. The code then lists keys found in only one design and values that differ.

- **customer_cities:** flat `string_agg(DISTINCT customer_name || ' in ' || customer_city, ' / ') GROUP BY customer_email`, against `name || ' in ' || city FROM customers`. Anomalies: `HAVING count(DISTINCT customer_city) > 1` and `HAVING count(DISTINCT customer_name) > 1` (update anomalies).
- **revenue_by_city:** flat `sum(unit_price::numeric * quantity::int) WHERE product_name NOT LIKE '%;%' GROUP BY customer_city`. That's the naive spreadsheet SUM, which can't read list cells. It's compared with the normalized revenue by current city. Anomalies: how many list rows were skipped (1NF violation), and the customers whose revenue is split across two cities.
- **product_catalog:** flat `string_agg(DISTINCT category) || ' at ' || string_agg(DISTINCT unit_price) GROUP BY product_name`, against product, category and list price. Anomalies: list cells posing as products (`quote_literal(product_name)`), and products sold at several prices (the price copied on purpose).
- **units_by_product:** flat `sum(quantity::int)` on single-value rows, against `sum(order_items.quantity)`. Anomaly: the list rows the SUM can't read.

## Tests (`npm test`, against the `step-05-test` branch)

91 tests in 8 files, **all passing** (about 9 minutes on the Windows drive under WSL):

- `schema.test.ts`: the migrations are recorded in order. The messy sheet has 711 rows, 6 list cells and two cities for Ayesha. The 3NF counts are 12, 7, 10, 360 and 720. Revenue matches the spreadsheet (4,190,840.00). The latest city and most common name win. The oil price is kept per sale. CHECK, NOT NULL, UNIQUE and foreign-key violations are each rejected with the right error code. A cross-company foreign key is refused (`23503`). `copy_demo_company` copies once, skips the second time, and refuses an empty or demo target.
- `sales-tools.test.ts`: `describe_schema` returns keys, foreign keys, checks and per-company counts, and refuses unknown tables. All ten questions answer. Revenue adds up the same across monthly, category, city and average. The limit and date range work. The inactive customer and both price changes are found. A reversed date range is a recoverable error. Unknown questions and extra `sql` arguments are rejected. Each `compare_designs` question reports the expected differences and anomalies.
- `tenancy.test.ts`: cross-tenant tests. Carol's own customer never appears for Alice. Bob (in Alice's company) sees Alice's data. Dave's empty company gets zero rows from every tool. An `orgId`, `org_id` or `company` argument is rejected by every tool.
- `database-failure.test.ts`: with a broken database, each tool returns a safe, recoverable error that leaks no host or user, and logs the real error. A second test runs the real driver (`neonDatabase`) against a port where nothing listens. It found a hang: after a failed connect, pg queued a `ROLLBACK` forever, so `src/db/client.ts` now only rolls back after a successful connect.
- `tools-list.test.ts`: the four tools, all `readOnlyHint: true`, the sales tools with `additionalProperties: false`, and an enum of ten questions.
- `concurrency.test.ts`: ten overlapping calls each open their own connection and give the same total. `createServer` builds a new server per request.
- `auth.test.ts` and `security.test.ts`: the step 4 sign-in, role and token tests, updated for the `sales` scope.

## Deploy (prompt 7)

1. `npm run db:migrate -- --db=step05` applied 0001 to 0005 cleanly to the fresh `step-05` branch.
2. `DATABASE_URL` secret: read `STEP05_DATABASE_URL` from `.dev.vars` with a one-line Node script and piped it straight into `npx wrangler secret put DATABASE_URL`, so it was never printed.
3. `BETTER_AUTH_SECRET` secret: a new random value, different from the local one, piped into `npx wrangler secret put BETTER_AUTH_SECRET`.
4. `npm run deploy`: https://learn-mcp-step-05.fazilat-jahan.workers.dev. Checks: `POST /mcp` without a token returns **401**, the protected-resource metadata lists `scopes_supported: ["sales"]`, and `/sign-in` returns **200**.

### Prompts to try in Claude and ChatGPT

1. "Explain how my sales database is organized: which tables there are, how they link to each other, and why it's designed this way."
2. "What was our revenue each month this year, and which month was best?"
3. "Who were our top 5 customers by revenue, and which city is each one in?"
4. "Which products changed price during the year, and what do we charge for them today?"
5. "Why did the old spreadsheet show Ayesha General Store in two different cities, and how does the new database prevent that?"

## A slip I made

I meant to apply only migration 0001 to the dev branch, show the anomalies, and then run 0002 to 0005. But a second `npm run db:migrate` (run to read a warning) applied the rest straight away. The anomaly queries only use `staging.flat_sales`, which the later migrations don't change, so the results above are the same. All five migrations then ran cleanly on the fresh `step-05` branch and in every test run.

## Screenshots

- `claude.png`: claude.ai calling `describe_schema` and explaining the 3NF tables and keys.
- `claude-2.png`: claude.ai answering "top 5 customers by revenue" with `answer_business_question` (`top_customers`).
- `claude-3.png`: claude.ai calling `compare_designs` (`customer_cities`), showing the update anomaly for Ayesha General Store.
- `chatgpt.png`: ChatGPT describing the sales database schema.
- `chatgpt-2.png`: ChatGPT answering monthly revenue with the best months.

## Still to do

- [x] `claude.png` and `chatgpt.png`: the model explaining the schema and answering a business question.
- [x] Reflection (below), in my own words.

## Reflection

- **What I learned:** How a flat spreadsheet causes update, insert and delete anomalies, and how 1NF, 2NF and 3NF split it into customers, categories, products, orders and order_items so each fact is stored once. Putting org_id in every primary and foreign key means a row can't point at another company's data, and unit_price is copied on purpose so old orders keep the price of the day.
- **What was hard, and how I got past it:** Setting up Neon: a branch was set to expire in a day and branch names had spaces, so I removed the expiry and renamed them step-05, dev and step-05-test. My new account saw no sales until the sample data was seeded into my own company.
- **What I will learn next on my own:** How Hyperdrive and row-level security in step 6 make the database itself enforce which company's rows a request can see.