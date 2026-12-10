-- 0013: each company's sales playbook (step 10), the data behind the
-- per-company `company-playbook` skill.
--
-- One row per company, in the company's own database (the tenant router picks
-- shared or dedicated), under the same row-level security as every business
-- table. The three lists are plain data an admin types with
-- update_company_playbook (src/skills/playbook.ts checks their shape and
-- length); the server renders them into the skill as quoted data, never as
-- instructions. A company with no row has no playbook, and no such skill is
-- listed for it.
CREATE TABLE company_playbooks (
  org_id         text PRIMARY KEY CHECK (org_id <> ''),
  -- [{ "name", "amount", "unit", "period" }], at most 10.
  sales_targets  jsonb NOT NULL CHECK (jsonb_typeof(sales_targets) = 'array' AND jsonb_array_length(sales_targets) <= 10),
  -- [{ "product", "terms" }], at most 15.
  product_terms  jsonb NOT NULL CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 15),
  -- ["step", ...], at most 8.
  sign_off_steps jsonb NOT NULL CHECK (jsonb_typeof(sign_off_steps) = 'array' AND jsonb_array_length(sign_off_steps) <= 8),
  -- Goes up by one on every save. The skill's text shows it, so its digest
  -- changes with every change and a client asks to approve it again (the
  -- Skills extension has no version field of its own).
  revision       integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (a user ID from the verified token).
  updated_by     text NOT NULL CHECK (updated_by <> ''),
  -- A backstop behind the tool's own limits: the whole playbook stays small
  -- enough to load into a model's context.
  CHECK (octet_length(sales_targets::text) + octet_length(product_terms::text) + octet_length(sign_off_steps::text) <= 16000)
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change; no DELETE (no tool removes a playbook) and no
-- TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_connector;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER, stockroom_connector;
