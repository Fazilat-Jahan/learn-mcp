-- 0007: row-level security on every table that holds a company's rows, and
-- the gaps row-level security leaves open (book lessons 19.8, 19.9, 19.10).
--
-- The rule, the same on every table:
--   a row is visible, and may be written, only when its org_id equals the
--   company set for the current transaction in app.tenant_id.
--
-- The Worker sets app.tenant_id once per tool call, inside forTenant
-- (src/db/client.ts), with set_config('app.tenant_id', $1, true): the company
-- from the verified token, for that transaction only.
--
-- current_setting('app.tenant_id', true): the `true` means "return NULL if it
-- was never set" instead of raising an error. org_id = NULL is never true, so a
-- query with no company set sees no rows and can write none: it FAILS CLOSED.
-- (After a transaction that set it ends, the setting reads as '' on that
-- connection, and every org_id has a CHECK that it isn't '', so that fails
-- closed too.)

-- ENABLE turns the policies on for the table. FORCE applies them to the
-- table's owner as well; without it the owner skips them silently. (On Neon
-- the owner role ALSO has BYPASSRLS, through neon_superuser, which skips them
-- regardless; that is why the Worker never connects as the owner.)
--
-- One policy per table, FOR ALL commands (SELECT, INSERT, UPDATE, DELETE) and
-- TO PUBLIC (every role, not only stockroom_connector), so no role can be
-- added later that the policy forgets.
--   USING       which existing rows a query may see, update or delete;
--   WITH CHECK  which rows an INSERT or UPDATE may leave behind. Spelled out,
--               not left to default to USING, so a reader sees both rules.

-- The five business tables.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables from step 5 hold company rows too (the old spreadsheet
-- and the in-between normal forms). Only flat_sales is readable by the
-- connector, but every table with an org_id gets the same guard, so a grant
-- added later can't expose another company's rows.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.sales_1nf FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.orders_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.orders_2nf FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.products_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.products_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.products_2nf FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.order_lines_2nf FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Gap 1: TRUNCATE. Row-level security doesn't apply to TRUNCATE: it empties
-- the whole table, every company's rows, in one statement. Take the right
-- away from everyone, the owner included (an owner holds every right on its
-- tables until it revokes one from itself). No tool or script truncates;
-- the test run rebuilds its branch with DROP SCHEMA instead.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, CURRENT_USER, stockroom_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, CURRENT_USER, stockroom_connector;

-- Gap 2: functions. Postgres lets EVERY role run a new function by default.
-- copy_demo_company (0005) writes into any company named in its argument, so
-- the connector must not be able to call it: only the owner's seed script
-- does. A SECURITY DEFINER function would be worse (it runs with its OWNER's
-- rights, BYPASSRLS included); this schema has none, and a test fails if the
-- connector can ever execute one.
REVOKE EXECUTE ON FUNCTION copy_demo_company(text) FROM PUBLIC;
-- And every function the owner creates from now on starts closed too.
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Gap 3: views. A view runs with its OWNER's rights unless it is
-- security_invoker, so a plain view over orders would show the connector
-- every company's rows; a materialized view has no row-level security at all.
-- There are none today. A test fails if the connector can ever read a view
-- that isn't security_invoker, or any materialized view.
