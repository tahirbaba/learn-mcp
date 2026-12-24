-- 0014: business events (step 15, the MCP Events extension).
--
-- events is a TRANSACTIONAL OUTBOX. create_order (and the import consumer) write the
-- event row in the SAME transaction as the order, so:
--   - a rolled-back order never announces itself (its event rolls back with it), and
--   - a send that fails after the commit loses nothing: the row waits, unpublished, until
--     the events queue publishes it.
-- seq is the poll cursor (events/poll and list_recent_events read "everything after seq").
-- dedupe_key makes an event happen at most once: an order's ID for order.created, the
-- month for sales.threshold_reached, so the threshold alert fires once a month, not on
-- every later order (the "last threshold sent" state lives in this unique key).
--
-- event_webhooks holds webhook subscriptions (events/subscribe). id is derived from
-- (user, url, event name, arguments), as the spec asks. The client's signing secret is
-- stored so deliveries can be signed; it is never returned by any method.
--
-- Like every business table: org_id, the tenant_isolation policy FORCEd on, and the
-- connector may read and write. Runs in every tenant database. It only ADDS tables and a
-- column, so steps 10 to 14, which share these databases, are unaffected.

CREATE TABLE events (
  org_id       text NOT NULL,
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  event_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb NOT NULL,
  dedupe_key   text NOT NULL CHECK (length(dedupe_key) <= 100),
  created_by   text NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, name, dedupe_key)
);
CREATE INDEX events_unpublished ON events (org_id, seq) WHERE published_at IS NULL;

CREATE TABLE event_webhooks (
  org_id         text NOT NULL,
  id             text NOT NULL,
  user_id        text NOT NULL,
  name           text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  url            text NOT NULL CHECK (url LIKE 'https://%' AND length(url) <= 500),
  secret         text NOT NULL CHECK (secret LIKE 'whsec_%'),
  refresh_before timestamptz NOT NULL,
  last_error     text CHECK (length(last_error) <= 200),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_webhooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_webhooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Subscriptions can be removed (events/unsubscribe, or a subscriber who left the company);
-- events are never deleted by the connector.
GRANT SELECT, INSERT, UPDATE ON events TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_webhooks TO stockroom_connector;
REVOKE TRUNCATE ON events, event_webhooks FROM PUBLIC, CURRENT_USER;

-- The monthly sales target that sales.threshold_reached watches. Admins set it with
-- update_company_settings; a company without a settings row uses the default.
ALTER TABLE company_settings ADD COLUMN monthly_sales_target numeric(14,2) NOT NULL DEFAULT 500000
  CHECK (monthly_sales_target > 0);
