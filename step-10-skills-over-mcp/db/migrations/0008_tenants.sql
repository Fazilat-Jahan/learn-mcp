-- 0008: the tenants catalog, which says where each company's data lives.
--
-- One row per company that is NOT on the default tier. No row means the
-- shared tier: the shared tables in this database, kept apart by row-level
-- security. A dedicated company names the Worker's Hyperdrive binding for its
-- own database, and the tenant router (src/db/router.ts) sends every one of
-- its transactions there. See TENANCY.md for why.
--
-- The catalog is read only in the SHARED database (it is the control plane).
-- The same numbered migrations run on every tenant database, so a dedicated
-- database has this table too, always empty.
CREATE TABLE tenants (
  org_id           text PRIMARY KEY CHECK (org_id <> ''),
  tier             text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A shared company has no binding; a dedicated one must name a Hyperdrive
  -- binding. The router also checks the name against its own allowlist.
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    OR (tier = 'dedicated' AND database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
  )
);

-- The same rule as every other table (0007): a company sees only its own row.
-- The router reads it inside a transaction with app.tenant_id set to the
-- company from the verified token, so one company can't learn another's tier.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read only for the connector: only the owner (npm run tenant:set) places a
-- company. A tool that could write here could move a company's traffic.
GRANT SELECT ON tenants TO stockroom_connector;
REVOKE TRUNCATE ON tenants FROM PUBLIC, CURRENT_USER, stockroom_connector;
