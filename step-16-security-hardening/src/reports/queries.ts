/**
 * The sales report SQL (steps 13 and 14). Every query names the company as org_id = $1 (the
 * second guard after row-level security, checked by test/query-check.test.ts).
 */

/**
 * The orders of one page: the years' orders after a cursor, in order_id order.
 * $2 first year, $3 cursor, $4 page size, $5 last year (step 14; the same as $2 for one year).
 */
const PAGE = `
  WITH page AS (
    SELECT order_id, customer_id, order_date FROM orders
     WHERE org_id = $1
       AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($5::int + 1, 1, 1)
       AND order_id > $3::bigint
     ORDER BY order_id LIMIT $4)`;

export const REPORT_SQL = {
  /** $2 run_id, $3 created_by, $4 year, $5 last year. Does nothing if the run ID is already used. */
  CREATE: `
    INSERT INTO sales_reports (org_id, run_id, created_by, year, to_year)
    SELECT $1, $2::uuid, $3, $4, $5
     WHERE NOT EXISTS (SELECT 1 FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid)`,

  /** $2 run_id. */
  FIND: `
    SELECT run_id::text AS run_id, created_by, year, coalesce(to_year, year) AS to_year, status, current_step, report,
           approved_by IS NOT NULL AS approved, refused_reason, order_count, pages_done, pages_total,
           created_at, updated_at, published_at
      FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`,

  /** The newest run started by this user. $2 user. */
  LATEST_FOR_USER: `
    SELECT run_id::text AS run_id, created_by, year, coalesce(to_year, year) AS to_year, status, current_step, report,
           approved_by IS NOT NULL AS approved, refused_reason, order_count, pages_done, pages_total,
           created_at, updated_at, published_at
      FROM sales_reports WHERE org_id = $1 AND created_by = $2
     ORDER BY created_at DESC LIMIT 1`,

  /** Shows progress while the run is still working. $2 run_id, $3 step label. */
  SET_STEP: `
    UPDATE sales_reports SET current_step = $3, updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,

  /** Step 14: progress in pages, for tasks/get. $2 run_id, $3 step label, $4 pages done, $5 pages in all. */
  SET_PROGRESS: `
    UPDATE sales_reports SET current_step = $3, pages_done = $4, pages_total = $5, updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,

  /** Step 14: the report is large, so the run waits for the user to confirm. $2 run_id, $3 order count. */
  AWAIT_CONFIRMATION: `
    UPDATE sales_reports
       SET status = 'awaiting_confirmation', order_count = $3, current_step = 'waiting for your confirmation', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,

  /** Step 14: the user confirmed, so the run carries on. $2 run_id. */
  CONFIRMED: `
    UPDATE sales_reports SET status = 'running', current_step = 'confirmed, reading orders', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_confirmation'`,

  /**
   * Step 14: cancels a run that hasn't produced its report yet. Returns the row only if it
   * changed, so tasks/cancel knows whether to stop the Workflow. $2 run_id, $3 reason.
   */
  CANCEL: `
    UPDATE sales_reports SET status = 'cancelled', refused_reason = $3, current_step = 'cancelled', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_confirmation')
    RETURNING run_id::text AS run_id`,

  /** Saves the finished report. Keyed by the run, so a retried step writes the same row. $2 run_id, $3 report. */
  SAVE_REPORT: `
    UPDATE sales_reports
       SET report = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for approval', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`,

  /** $2 run_id, $3 approver. Only from awaiting_approval, so publishing twice is a no-op. */
  PUBLISH: `
    UPDATE sales_reports
       SET status = 'published', approved_by = $3, published_at = now(), current_step = 'published', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_approval'`,

  /** Ends a run that can't finish. $2 run_id, $3 status (refused, expired, failed, cancelled), $4 reason. */
  END: `
    UPDATE sales_reports
       SET status = $3, refused_reason = $4, current_step = 'stopped', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,

  /** How many orders the years hold, to know how many pages to read. $2 first year, $3 last year. */
  COUNT_ORDERS: `
    SELECT count(*)::int AS n FROM orders
     WHERE org_id = $1
       AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($3::int + 1, 1, 1)`,

  /** The page's last order_id (the next cursor) and order count. */
  PAGE_CURSOR: `${PAGE}
    SELECT max(order_id)::text AS last_id, count(*)::int AS orders FROM page`,

  /** Revenue and orders by month for one page. Revenue is quantity × the price paid. */
  PAGE_BY_MONTH: `${PAGE}
    SELECT to_char(p.order_date, 'YYYY-MM') AS key,
           sum(i.quantity * i.unit_price)::float8 AS revenue, count(DISTINCT p.order_id)::int AS orders
      FROM page p JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
     GROUP BY 1`,

  /** Revenue and units by product for one page. */
  PAGE_BY_PRODUCT: `${PAGE}
    SELECT pr.name AS key, sum(i.quantity * i.unit_price)::float8 AS revenue, sum(i.quantity)::int AS units
      FROM page p
      JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
      JOIN products pr ON pr.org_id = $1 AND pr.product_id = i.product_id
     GROUP BY 1`,

  /** Revenue and orders by customer for one page. */
  PAGE_BY_CUSTOMER: `${PAGE}
    SELECT c.name AS key, sum(i.quantity * i.unit_price)::float8 AS revenue, count(DISTINCT p.order_id)::int AS orders
      FROM page p
      JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
      JOIN customers c ON c.org_id = $1 AND c.customer_id = p.customer_id
     GROUP BY 1`,

  /** The newest year with orders, the default report year. */
  LATEST_YEAR: `SELECT max(extract(year FROM order_date))::int AS y FROM orders WHERE org_id = $1`,
} as const;
