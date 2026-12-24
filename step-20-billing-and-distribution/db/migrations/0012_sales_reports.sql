-- 0012: sales reports made by the generate_sales_report Workflow (step 13).
-- start_sales_report records a run here (status 'running'); the Workflow's steps move it
-- on: 'awaiting_approval' once the report is saved, then 'published', 'refused' (someone
-- lost the right before publishing) or 'expired' (nobody approved in time).
--
-- Idempotency: one row per (company, run_id). The save step is an UPDATE keyed by the run,
-- so a retried step writes the same report again instead of a second copy.
--
-- Like every business table: org_id, the tenant_isolation policy FORCEd on, and the
-- connector may read and write but not delete or truncate. Runs in every tenant database.
-- It only ADDS a table, so steps sharing this branch (11 and 12) are unaffected.

CREATE TABLE sales_reports (
  org_id         text NOT NULL,
  run_id         uuid NOT NULL,
  created_by     text NOT NULL,
  year           integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status         text NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step   text NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 60),
  report         jsonb,
  approved_by    text,
  refused_reason text CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id)
);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_connector;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, CURRENT_USER;
