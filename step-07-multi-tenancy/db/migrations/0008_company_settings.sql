-- 0008: per-company settings (step 7), under the same row-level security as the sales tables.
--
-- One row per company. A company with no row uses the defaults below (the tool returns
-- them without writing). Like every business table, it carries org_id, has the
-- tenant_isolation policy FORCEd on, and the connector may read and write it but not
-- truncate it.
--
-- This migration runs in EVERY tenant database (the shared one and each dedicated one),
-- so a dedicated company keeps row-level security as its second guard too.

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY,
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  -- Pakistan's fiscal year starts in July, so 7 is the default.
  fiscal_year_start_month integer NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order total at or above this counts as a "large" sale (whole currency units).
  sales_threshold         numeric(12, 2) NOT NULL DEFAULT 10000 CHECK (sales_threshold >= 0 AND sales_threshold <= 100000000),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;
