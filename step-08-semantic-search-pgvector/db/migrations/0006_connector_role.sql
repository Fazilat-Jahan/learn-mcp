-- 0006: stockroom_connector, the least-privilege role the Worker connects as.
--
-- Two roles from now on:
--   * the OWNER role (neondb_owner) runs these migrations and owns the tables.
--     On Neon it belongs to neon_superuser and has BYPASSRLS, so it must never
--     be the role a request runs as.
--   * stockroom_connector is the role behind Hyperdrive. It can read and write
--     business rows, but it owns nothing, so it can't change the schema, and it
--     has NOBYPASSRLS, so the row-level security policies in 0007 always apply.
--
-- Why in SQL and not in the Neon console: a role made in the console or the
-- API joins neon_superuser and gets BYPASSRLS, which skips every policy.
--
-- No password here: this file is committed. `npm run db:connector` sets the
-- password on each branch from .dev.vars. A LOGIN role with no password can't
-- sign in at all, so a branch where it was never set fails closed.

-- Roles belong to the whole branch, not to one schema, so this must be safe to
-- run on a branch that already has the role (the test branch keeps its roles
-- when the test run drops and rebuilds the schemas).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- Also on a role that already existed: whatever it had before, it now has
-- no BYPASSRLS. A test reads pg_roles.rolbypassrls and fails if this drifts.
ALTER ROLE stockroom_connector NOBYPASSRLS;

-- Postgres 15+ already denies CREATE on the public schema to everyone but its
-- owner; saying it again keeps that true on any database these files meet.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- USAGE lets the role look names up in a schema. It grants no right on any table.
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- The five business tables: read and write rows. No TRUNCATE (row-level
-- security doesn't apply to it), no REFERENCES, no TRIGGER, and no ALTER or
-- DROP, which only the owner has.
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_connector;

-- The old spreadsheet, read only, for compare_designs. The other staging
-- tables and schema_migrations get nothing: no tool reads them.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;
