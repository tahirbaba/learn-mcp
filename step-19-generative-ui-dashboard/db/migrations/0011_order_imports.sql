-- 0011: bulk order imports (step 12). bulk_import_orders records an import here, then
-- the queue consumer records each CSV row's outcome. get_import_status reads both.
--
-- Idempotency: one import_rows row per (company, import, row number). The consumer
-- inserts it in the SAME transaction as the order it creates, and skips a row that is
-- already there, so a message delivered twice never creates a second order.
--
-- Like every business table: org_id, the tenant_isolation policy FORCEd on, and the
-- connector may read and write but not delete or truncate. Runs in every tenant database.
-- It only ADDS tables, so a step sharing this branch (step 11) is unaffected.

CREATE TABLE imports (
  org_id         text NOT NULL,
  import_id      uuid NOT NULL,
  created_by     text NOT NULL,
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'refused')),
  total_rows     integer NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  refused_reason text CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text NOT NULL,
  import_id  uuid NOT NULL,
  row_no     integer NOT NULL CHECK (row_no >= 1),
  status     text NOT NULL CHECK (status IN ('done', 'failed')),
  order_ref  text,
  reason     text CHECK (length(reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO stockroom_connector;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;
