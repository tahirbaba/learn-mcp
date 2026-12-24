/**
 * Step 20: the billing SQL. Every statement runs inside forBilling (the company set for the
 * transaction) and filters by org_id = $1 too, like every business query. plans has no
 * org_id: it is the same price list for everyone.
 */
export const BILLING_SQL = {
  /** $1 org_id. The company's plan with its limits; no row means free. */
  PLAN: `
    SELECT p.plan_id, p.name, p.monthly_units, p.max_import_rows, p.multi_year_reports, p.price_usd_cents,
           coalesce(cp.status, 'active') AS status
      FROM plans p
      LEFT JOIN company_plans cp ON cp.org_id = $1
     WHERE p.plan_id = coalesce(cp.plan_id, 'free')`,
  /** The price list, cheapest first. No org_id: the same for every company. */
  ALL_PLANS: `SELECT plan_id, name, monthly_units, max_import_rows, multi_year_reports, price_usd_cents, stripe_price_id FROM plans ORDER BY rank`,
  /** $1 plan_id. The plan's Stripe price (test mode). No org_id: the same for every company. */
  PRICE: `SELECT stripe_price_id FROM plans WHERE plan_id = $1`,
  /** $1 org_id, $2 session_id, $3 plan_id, $4 created_by. */
  RECORD_SESSION: `
    INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by)
    SELECT $1, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE org_id = $1 AND session_id = $2)`,
  /** $1 org_id, $2 session_id. The plan the session was created for, from OUR record. */
  SESSION: `SELECT plan_id, subscription_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2`,
  /** $1 org_id, $2 session_id, $3 subscription_id. */
  COMPLETE_SESSION: `UPDATE checkout_sessions SET completed_at = now(), subscription_id = $3 WHERE org_id = $1 AND session_id = $2`,
  /** $1 org_id, $2 subscription_id. The newest session for that subscription. */
  SESSION_FOR_SUBSCRIPTION: `SELECT session_id, plan_id FROM checkout_sessions WHERE org_id = $1 AND subscription_id = $2`,
  /** $1 org_id, $2 event_id, $3 type. Returns a row only the FIRST time an event is seen. */
  CLAIM_EVENT: `
    INSERT INTO stripe_events (org_id, event_id, type)
    SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM stripe_events WHERE org_id = $1 AND event_id = $2)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id`,
  /**
   * $1 org_id, $2 plan_id, $3 status, $4 customer, $5 subscription, $6 event time (Stripe's
   * created, seconds). Applies only if this event is not older than the one that set the
   * current plan, so out-of-order delivery can't undo a newer change. Returns the row if applied.
   */
  APPLY_PLAN: `
    INSERT INTO company_plans AS cp (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, plan_event_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (org_id) DO UPDATE
       SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status,
           stripe_customer_id = coalesce(EXCLUDED.stripe_customer_id, cp.stripe_customer_id),
           stripe_subscription_id = coalesce(EXCLUDED.stripe_subscription_id, cp.stripe_subscription_id),
           plan_event_at = EXCLUDED.plan_event_at, updated_at = now()
     WHERE cp.org_id = $1 AND cp.plan_event_at <= EXCLUDED.plan_event_at
    RETURNING plan_id`,
} as const;
