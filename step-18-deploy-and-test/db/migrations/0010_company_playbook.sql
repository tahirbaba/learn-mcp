-- 0010: each company's playbook (step 10): its monthly sales target, product terms and
-- sign-off steps. The server renders this row into the company-playbook skill for that
-- company only. It is plain DATA an admin typed, so the columns are short and checked.
--
-- Like every business table: org_id, the tenant_isolation policy FORCEd on, and the
-- connector may read and write it but not delete or truncate it. Runs in every tenant
-- database (shared and dedicated).

CREATE TABLE company_playbooks (
  org_id               text PRIMARY KEY,
  -- In the company's currency (company_settings.currency), whole units.
  monthly_sales_target numeric(14, 2) CHECK (monthly_sales_target >= 0 AND monthly_sales_target <= 10000000000),
  product_terms        text NOT NULL DEFAULT '' CHECK (length(product_terms) <= 600),
  signoff_steps        text NOT NULL DEFAULT '' CHECK (length(signoff_steps) <= 600),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text NOT NULL
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_connector;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER;
