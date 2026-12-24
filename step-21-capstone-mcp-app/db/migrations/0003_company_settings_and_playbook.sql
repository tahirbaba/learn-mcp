-- 0003: per-company settings (cached in KV) and the company's reorder playbook (the
-- per-company skill, served only to that company).

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY,
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  -- A purchase order at or above this total needs a manager's approval.
  approval_threshold      numeric(12, 2) NOT NULL DEFAULT 50000 CHECK (approval_threshold >= 0 AND approval_threshold <= 100000000),
  default_lead_time_days  integer NOT NULL DEFAULT 7 CHECK (default_lead_time_days BETWEEN 1 AND 120),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL
);

CREATE TABLE company_playbooks (
  org_id         text PRIMARY KEY,
  reorder_rules  text NOT NULL DEFAULT '' CHECK (length(reorder_rules) <= 800),
  approvers      text NOT NULL DEFAULT '' CHECK (length(approvers) <= 300),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text NOT NULL
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_settings', 'company_playbooks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON company_settings, company_playbooks TO stockroom_connector;
REVOKE TRUNCATE ON company_settings, company_playbooks FROM PUBLIC, CURRENT_USER;
