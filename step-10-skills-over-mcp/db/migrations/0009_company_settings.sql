-- 0009: each company's own settings (book lesson 19.11).
--
-- One row per company, in the company's own database (the tenant router picks
-- shared or dedicated), under the same row-level security as every business
-- table. A company with no row has not set its settings yet: the tools say so
-- plainly instead of inventing a shared default.
CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY CHECK (org_id <> ''),
  -- ISO 4217 code; the tool narrows it to the currencies Stockroom supports.
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 = January ... 12 = December.
  fiscal_year_start_month integer NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders whose total is at or above this amount count as large sales.
  sales_threshold         numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed them (a user ID from the verified token).
  updated_by              text NOT NULL CHECK (updated_by <> '')
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change; no DELETE (no tool removes a company's settings)
-- and no TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER, stockroom_connector;
