/**
 * The sales report SQL (step 13). Every query names the company as org_id = $1 (the
 * second guard after row-level security, checked by test/query-check.test.ts).
 */

/** The orders of one page: the year's orders after a cursor, in order_id order. $2 year, $3 cursor, $4 page size. */
const PAGE = `
  WITH page AS (
    SELECT order_id, customer_id, order_date FROM orders
     WHERE org_id = $1
       AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1)
       AND order_id > $3::bigint
     ORDER BY order_id LIMIT $4)`;

export const REPORT_SQL = {
  /** $2 run_id, $3 created_by, $4 year. Does nothing if the run ID is already used. */
  CREATE: `
    INSERT INTO sales_reports (org_id, run_id, created_by, year)
    SELECT $1, $2::uuid, $3, $4
     WHERE NOT EXISTS (SELECT 1 FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid)`,

  /** $2 run_id. */
  FIND: `
    SELECT run_id::text AS run_id, created_by, year, status, current_step, report,
           approved_by IS NOT NULL AS approved, refused_reason, created_at, updated_at, published_at
      FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`,

  /** The newest run started by this user. $2 user. */
  LATEST_FOR_USER: `
    SELECT run_id::text AS run_id, created_by, year, status, current_step, report,
           approved_by IS NOT NULL AS approved, refused_reason, created_at, updated_at, published_at
      FROM sales_reports WHERE org_id = $1 AND created_by = $2
     ORDER BY created_at DESC LIMIT 1`,

  /** Shows progress while the run is still working. $2 run_id, $3 step label. */
  SET_STEP: `
    UPDATE sales_reports SET current_step = $3, updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,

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

  /** Ends a run that can't finish. $2 run_id, $3 status (refused, expired, failed), $4 reason. */
  END: `
    UPDATE sales_reports
       SET status = $3, refused_reason = $4, current_step = 'stopped', updated_at = now()
     WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`,

  /** How many of the year's orders there are, to know how many pages to read. $2 year. */
  COUNT_ORDERS: `
    SELECT count(*)::int AS n FROM orders
     WHERE org_id = $1
       AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1)`,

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
