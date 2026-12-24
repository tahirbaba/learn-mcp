-- 0015: plans, each company's plan, Stripe Checkout sessions and processed Stripe events
-- (step 20).
--
-- plans is the price list: the same for every company, so it has no org_id and no
-- policy, and the connector may only read it. Limits are per month. stripe_price_id is
-- filled in by `npm run stripe:setup` (test mode); it is not a secret.
--
-- Billing is the platform's record of each customer, so the server keeps it in the SHARED
-- database for every company, whatever its tier (forBilling in src/tenant/db.ts). The
-- table still exists in every tenant database, because every database gets the same
-- migrations; only the shared one is used.
--
--   company_plans      one row per company that has ever paid. No row means free.
--                      plan_event_at is the Stripe time of the event that set the plan, so
--                      an OLDER event arriving later can't undo a newer change.
--   checkout_sessions  every Checkout session the server created, recorded against the
--                      company and the admin who asked. The webhook finds the company
--                      HERE, never from Stripe metadata or anything a client sent.
--   stripe_events      every event processed, so a redelivered event changes nothing.
--
-- The webhook arrives with no signed-in user, so tenant_isolation hides every row. The
-- one narrow way in is the webhook_lookup policy on checkout_sessions: it shows a row only
-- to a transaction that has set app.checkout_session (or app.stripe_subscription) to that
-- row's exact ID, which only a signature-verified Stripe event carries. It is SELECT only,
-- and the lookup reads nothing but org_id. Then the server sets the tenant (the step 6
-- helper) before it changes anything. No SECURITY DEFINER function, no BYPASSRLS.

CREATE TABLE plans (
  plan_id             text PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'business')),
  name                text NOT NULL,
  rank                int NOT NULL UNIQUE,
  monthly_units       int NOT NULL CHECK (monthly_units > 0),
  max_import_rows     int NOT NULL CHECK (max_import_rows > 0),
  multi_year_reports  boolean NOT NULL,
  price_usd_cents     int NOT NULL CHECK (price_usd_cents >= 0),
  stripe_price_id     text CHECK (stripe_price_id IS NULL OR stripe_price_id LIKE 'price_%')
);

-- Free covers a trial and a small shop on the free Cloudflare and Neon plans; Pro and
-- Business pay for Workers Paid, Neon Launch and Workers AI with room to spare (NOTES.md).
INSERT INTO plans (plan_id, name, rank, monthly_units, max_import_rows, multi_year_reports, price_usd_cents) VALUES
  ('free',     'Free',     0,    300, 100, false,    0),
  ('pro',      'Pro',      1,   5000, 500, true,  1900),
  ('business', 'Business', 2,  50000, 500, true,  9900);

CREATE TABLE company_plans (
  org_id                  text PRIMARY KEY,
  plan_id                 text NOT NULL REFERENCES plans (plan_id),
  status                  text NOT NULL CHECK (status IN ('active', 'canceled')),
  stripe_customer_id      text,
  stripe_subscription_id  text,
  plan_event_at           bigint NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  org_id           text NOT NULL,
  session_id       text NOT NULL PRIMARY KEY CHECK (session_id LIKE 'cs_%'),
  plan_id          text NOT NULL REFERENCES plans (plan_id) CHECK (plan_id <> 'free'),
  created_by       text NOT NULL,
  subscription_id  text UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE INDEX checkout_sessions_org ON checkout_sessions (org_id, created_at DESC);

CREATE TABLE stripe_events (
  org_id       text NOT NULL,
  event_id     text NOT NULL PRIMARY KEY CHECK (event_id LIKE 'evt_%'),
  type         text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- The webhook's narrow lookup (see the top). SELECT only: it can't write anything.
CREATE POLICY webhook_lookup ON checkout_sessions FOR SELECT
  USING (session_id = current_setting('app.checkout_session', true)
         OR subscription_id = current_setting('app.stripe_subscription', true));

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stripe_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON plans TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_connector;
GRANT SELECT, INSERT ON stripe_events TO stockroom_connector;
REVOKE TRUNCATE ON plans, company_plans, checkout_sessions, stripe_events FROM PUBLIC, CURRENT_USER;
