/**
 * Every events query, in one registry the query check reads. $1 is ALWAYS the caller's
 * company and every query says org_id = $1 itself; row-level security is the second guard.
 */
export const EVENTS_SQL = {
  /**
   * order.created, in the order's own transaction. $2 dedupe key (the order ref), $3 the
   * payload, $4 who created it. ON CONFLICT: a retried import row can't announce twice.
   */
  ORDER_CREATED: `
    INSERT INTO events (org_id, name, data, dedupe_key, created_by)
    SELECT $1, 'order.created', $3::jsonb, $2, $4
      FROM orders WHERE org_id = $1 AND order_ref = $2
    ON CONFLICT (org_id, name, dedupe_key) DO NOTHING`,

  /**
   * sales.threshold_reached, in the same transaction, only if the order's month has now
   * reached the company's target, and only ONCE per month (the unique dedupe key is the
   * month). $2 the month's first day, $3 who created the order.
   */
  THRESHOLD: `
    WITH month AS (
      SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2) AS total
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')
    ), target AS (
      SELECT coalesce((SELECT monthly_sales_target FROM company_settings WHERE org_id = $1), 500000)::numeric(14,2) AS amount
    )
    INSERT INTO events (org_id, name, data, dedupe_key, created_by)
    SELECT $1, 'sales.threshold_reached',
           jsonb_build_object('month', to_char($2::date, 'YYYY-MM'), 'total', month.total::text, 'threshold', target.amount::text),
           to_char($2::date, 'YYYY-MM'), $3
      FROM month, target
     WHERE month.total >= target.amount
    ON CONFLICT (org_id, name, dedupe_key) DO NOTHING
    RETURNING event_id`,

  /** The newest position, for a poll that starts "from now". */
  HEAD: `SELECT coalesce(max(seq), 0)::text AS seq FROM events WHERE org_id = $1`,

  /** Events after a cursor, oldest first. $2 cursor (seq), $3 name or null for all, $4 limit + 1. */
  AFTER: `
    SELECT seq::text AS seq, event_id::text AS event_id, name, data, occurred_at
      FROM events
     WHERE org_id = $1 AND seq > $2::bigint AND ($3::text IS NULL OR name = $3::text)
     ORDER BY seq
     LIMIT $4`,

  /** The newest events, for list_recent_events with no cursor. $2 name or null, $3 limit. */
  RECENT: `
    SELECT seq::text AS seq, event_id::text AS event_id, name, data, occurred_at
      FROM events
     WHERE org_id = $1 AND ($2::text IS NULL OR name = $2::text)
     ORDER BY seq DESC
     LIMIT $3`,

  /**
   * Claims the company's unpublished events for the publisher. Marking them published in
   * the same statement means a duplicate publish message finds nothing and does nothing.
   */
  CLAIM_UNPUBLISHED: `
    UPDATE events SET published_at = now()
     WHERE org_id = $1 AND published_at IS NULL
     RETURNING seq::text AS seq, event_id::text AS event_id, name, data, occurred_at`,

  /** One event by ID, for a webhook delivery message. */
  ONE: `SELECT seq::text AS seq, event_id::text AS event_id, name, data, occurred_at FROM events WHERE org_id = $1 AND event_id = $2::uuid`,

  /** Live webhook subscriptions for an event name. $2 name. */
  WEBHOOKS_FOR: `SELECT id, user_id, url FROM event_webhooks WHERE org_id = $1 AND name = $2 AND refresh_before > now()`,

  /** One subscription, with its secret, for signing a delivery. $2 id. */
  WEBHOOK: `SELECT id, user_id, name, url, secret, refresh_before FROM event_webhooks WHERE org_id = $1 AND id = $2`,

  /** events/subscribe: create, or refresh in place (a new secret and TTL). */
  SUBSCRIBE: `
    INSERT INTO event_webhooks AS w (org_id, id, user_id, name, url, secret, refresh_before)
    VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
    ON CONFLICT (org_id, id) DO UPDATE
       SET secret = EXCLUDED.secret, refresh_before = EXCLUDED.refresh_before, last_error = NULL
     WHERE w.org_id = $1 AND w.user_id = $3
    RETURNING id, refresh_before, last_error`,

  /** events/unsubscribe, by the subscriber only. $2 id, $3 user. */
  UNSUBSCRIBE: `DELETE FROM event_webhooks WHERE org_id = $1 AND id = $2 AND user_id = $3`,

  /** Drops a subscription whose owner left the company. $2 id. */
  DROP_WEBHOOK: `DELETE FROM event_webhooks WHERE org_id = $1 AND id = $2`,

  /** Records why the last delivery failed. $2 id, $3 reason. */
  WEBHOOK_ERROR: `UPDATE event_webhooks SET last_error = $3 WHERE org_id = $1 AND id = $2`,
} as const;
