/**
 * Every Stockroom Inventory query, in one registry the query check reads
 * (test/query-check.test.ts). Each statement says org_id = $1: the caller's company from
 * the verified token, as the second guard beside row-level security. No tool accepts SQL.
 *
 * Stock on hand is always SUM(stock_movements.quantity): there is no stored stock number
 * that could drift from the history.
 */

/** One row per product, with stock on hand and its status against the reorder point. */
const STOCK_SELECT = `
  SELECT p.product_id, p.sku, p.name, c.name AS category, p.unit, p.unit_cost::float8 AS unit_cost,
         p.reorder_point, p.reorder_qty, s.name AS supplier,
         coalesce(m.on_hand, 0)::int AS on_hand,
         CASE WHEN coalesce(m.on_hand, 0) <= 0 THEN 'out'
              WHEN coalesce(m.on_hand, 0) <= p.reorder_point THEN 'low'
              ELSE 'ok' END AS status
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
    LEFT JOIN (SELECT product_id, sum(quantity) AS on_hand FROM stock_movements WHERE org_id = $1 GROUP BY product_id) m
           ON m.product_id = p.product_id
   WHERE p.org_id = $1 AND p.active`;

export const INVENTORY_SQL = {
  /**
   * $2 search (part of name or SKU, or null), $3 only low or out (bool), $4 after SKU
   * (cursor, or ''), $5 limit + 1.
   */
  LIST_STOCK: `
    SELECT * FROM (${STOCK_SELECT}) x
     WHERE ($2::text IS NULL OR x.name ILIKE '%' || $2 || '%' OR x.sku ILIKE '%' || $2 || '%')
       AND (NOT $3::bool OR x.status <> 'ok')
       AND x.sku > $4
     ORDER BY x.sku
     LIMIT $5`,
  /** $2 sku. */
  PRODUCT: `SELECT * FROM (${STOCK_SELECT}) x WHERE x.sku = $2`,
  /** $2 product_id, $3 limit. Newest first. */
  RECENT_MOVEMENTS: `
    SELECT movement_id::text AS movement_id, quantity, kind, note, created_by, occurred_at
      FROM stock_movements WHERE org_id = $1 AND product_id = $2
     ORDER BY occurred_at DESC, movement_id DESC LIMIT $3`,
  /** $2 product_id. Locks the product row, so two writers to one product's stock queue up. */
  LOCK_PRODUCT: `SELECT product_id FROM products WHERE org_id = $1 AND product_id = $2 FOR UPDATE`,
  /** $2 product_id. */
  ON_HAND: `SELECT coalesce(sum(quantity), 0)::int AS on_hand FROM stock_movements WHERE org_id = $1 AND product_id = $2`,
  /** $2 product_id, $3 quantity (signed), $4 kind, $5 note, $6 created_by, $7 po_id or null. */
  ADD_MOVEMENT: `
    INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, po_id)
    SELECT $1, $2, $3, $4, $5, $6, $7 WHERE EXISTS (SELECT 1 FROM products WHERE org_id = $1 AND product_id = $2)
    RETURNING movement_id::text AS movement_id`,

  /** Suppliers with how many active products each supplies. */
  LIST_SUPPLIERS: `
    SELECT s.supplier_id, s.name, s.email, s.phone, s.lead_time_days, s.terms,
           (SELECT count(*)::int FROM products p WHERE p.org_id = $1 AND p.preferred_supplier_id = s.supplier_id AND p.active) AS products
      FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name`,
  /** $2 name (case-insensitive exact). */
  SUPPLIER_BY_NAME: `SELECT supplier_id, name, lead_time_days FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)`,
  /** $2 name, $3 email, $4 phone, $5 lead_time_days, $6 terms. Nothing if the name is taken. */
  ADD_SUPPLIER: `
    INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms)
    SELECT $1, $2, $3, $4, $5, $6 WHERE NOT EXISTS (SELECT 1 FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2))
    RETURNING supplier_id`,

  /** Products at or below their reorder point, with the suggested order, by supplier. */
  REORDER_SUGGESTIONS: `
    SELECT x.sku, x.name, x.on_hand, x.reorder_point, x.reorder_qty, x.unit, x.unit_cost, x.supplier
      FROM (${STOCK_SELECT}) x
     WHERE x.status <> 'ok'
       AND NOT EXISTS (
         SELECT 1 FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
          WHERE l.org_id = $1 AND l.product_id = x.product_id AND o.status IN ('awaiting_approval', 'approved'))
     ORDER BY x.supplier NULLS LAST, x.sku`,

  /** $2 skus (text[]). Products for a new PO line, with their current cost. */
  PRODUCTS_BY_SKU: `SELECT product_id, sku, name, unit_cost::float8 AS unit_cost FROM products WHERE org_id = $1 AND active AND sku = ANY($2::text[])`,
  /** The next PO number for the company (unique per company; a race fails on the unique key). */
  NEXT_PO_NUMBER: `SELECT coalesce(max(po_number), 0) + 1 AS n FROM purchase_orders WHERE org_id = $1`,
  /** $2 po_number, $3 supplier_id, $4 status, $5 note, $6 created_by. Approved at once below the threshold. */
  CREATE_PO: `
    INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by, approved_by, approved_at)
    SELECT $1, $2, $3, $4, $5, $6, CASE WHEN $4 = 'approved' THEN $6 END, CASE WHEN $4 = 'approved' THEN now() END
     WHERE EXISTS (SELECT 1 FROM suppliers WHERE org_id = $1 AND supplier_id = $3)
    RETURNING po_id`,
  /** $2 po_id, $3 line_no, $4 product_id, $5 quantity, $6 unit_cost. */
  ADD_PO_LINE: `
    INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
    SELECT $1, $2, $3, $4, $5, $6 WHERE EXISTS (SELECT 1 FROM purchase_orders WHERE org_id = $1 AND po_id = $2)`,
  /** $2 po_number. The PO with its supplier and total. */
  PO: `
    SELECT o.po_id, o.po_number, 'PO-' || lpad(o.po_number::text, 4, '0') AS po_ref, s.name AS supplier, s.lead_time_days,
           o.status, o.note, o.created_by, o.created_at, o.approved_by, o.approved_at, o.received_at, o.cancelled_reason,
           (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = $1 AND l.po_id = o.po_id) AS total
      FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
     WHERE o.org_id = $1 AND o.po_number = $2`,
  /** $2 po_id. */
  PO_LINES: `
    SELECT l.line_no, p.sku, p.name, l.quantity, l.unit_cost::float8 AS unit_cost, (l.quantity * l.unit_cost)::float8 AS amount, l.product_id
      FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
  /** $2 status or null, $3 limit. Newest first. */
  LIST_POS: `
    SELECT 'PO-' || lpad(o.po_number::text, 4, '0') AS po_ref, s.name AS supplier, o.status, o.created_at,
           (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = $1 AND l.po_id = o.po_id) AS total
      FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
     WHERE o.org_id = $1 AND ($2::text IS NULL OR o.status = $2)
     ORDER BY o.po_number DESC LIMIT $3`,
  /** $2 po_id, $3 from status, $4 to status, $5 user. Moves a PO on only from the expected status. */
  SET_PO_STATUS: `
    UPDATE purchase_orders
       SET status = $4,
           approved_by = CASE WHEN $4 = 'approved' THEN $5 ELSE approved_by END,
           approved_at = CASE WHEN $4 = 'approved' THEN now() ELSE approved_at END,
           received_by = CASE WHEN $4 = 'received' THEN $5 ELSE received_by END,
           received_at = CASE WHEN $4 = 'received' THEN now() ELSE received_at END
     WHERE org_id = $1 AND po_id = $2 AND status = $3
    RETURNING po_id`,
  /** $2 po_id, $3 reason. Only a PO that hasn't been received. */
  CANCEL_PO: `
    UPDATE purchase_orders SET status = 'cancelled', cancelled_reason = $3
     WHERE org_id = $1 AND po_id = $2 AND status IN ('awaiting_approval', 'approved')
    RETURNING po_id`,

  /** Dashboard: one row of headline numbers. */
  KPIS: `
    SELECT count(*)::int AS products,
           count(*) FILTER (WHERE x.status = 'low')::int AS low,
           count(*) FILTER (WHERE x.status = 'out')::int AS out,
           coalesce(sum(greatest(x.on_hand, 0) * x.unit_cost), 0)::float8 AS stock_value,
           (SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status = 'awaiting_approval') AS awaiting_approval,
           (SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status = 'approved') AS on_order
      FROM (${STOCK_SELECT}) x`,
  /** Dashboard: stock value by category. */
  VALUE_BY_CATEGORY: `
    SELECT x.category, coalesce(sum(greatest(x.on_hand, 0) * x.unit_cost), 0)::float8 AS value
      FROM (${STOCK_SELECT}) x GROUP BY x.category ORDER BY value DESC`,
  /** Dashboard: what to reorder first (out, then lowest cover). $2 limit. */
  LOW_STOCK: `
    SELECT x.sku, x.name, x.on_hand, x.reorder_point, x.supplier, x.status
      FROM (${STOCK_SELECT}) x WHERE x.status <> 'ok'
     ORDER BY (x.status = 'out') DESC, x.on_hand::float8 / greatest(x.reorder_point, 1), x.sku LIMIT $2`,
} as const;
