/**
 * Every query the order tools run, in one place so the query check in
 * test/query-check.test.ts can read them.
 *
 * Rule for every query in this server: $1 is ALWAYS the caller's company (org_id from
 * the verified token), and every business query says `org_id = $1` itself. Row-level
 * security is the second guard behind this filter, not a replacement for it.
 */

// The filters list_orders and its summary share. $2 from, $3 to, $4 customer text, $5 product text.
const ORDER_FILTER = `
     o.org_id = $1
     AND ($2::date IS NULL OR o.order_date >= $2::date)
     AND ($3::date IS NULL OR o.order_date <= $3::date)
     AND ($4::text IS NULL OR strpos(lower(c.name), lower($4::text)) > 0)
     AND ($5::text IS NULL OR EXISTS (
           SELECT 1 FROM order_items fi
             JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
            WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id
              AND strpos(lower(fp.name), lower($5::text)) > 0))`;

export const ORDERS_SQL = {
  /**
   * One page of orders, newest first. Keyset ("cursor") pagination: the page after the
   * cursor is every order that sorts after (order_date, order_id) of the last row seen.
   * Unlike OFFSET, it stays fast and doesn't skip or repeat rows when new orders arrive.
   * $6 cursor date, $7 cursor order_id, $8 page size + 1 (the extra row says "there's more").
   */
  LIST_PAGE: `
    SELECT o.order_id::text AS order_id, o.order_ref, o.order_date::text AS order_date,
           c.name AS customer, c.city,
           count(i.line_no)::int AS lines,
           sum(i.quantity * i.unit_price)::numeric(14,2) AS total
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE ${ORDER_FILTER}
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
     GROUP BY o.order_id, o.order_ref, o.order_date, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,

  /** Totals for every order that matches the filters, not just this page. */
  LIST_SUMMARY: `
    SELECT count(DISTINCT o.order_id)::int AS matching_orders,
           coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2) AS matching_revenue,
           min(o.order_date)::text AS first_order_date,
           max(o.order_date)::text AS last_order_date
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE ${ORDER_FILTER}`,

  /** $2 the customer's email. */
  FIND_CUSTOMER: `
    SELECT customer_id::text AS customer_id, name, city
      FROM customers WHERE org_id = $1 AND lower(email) = lower($2::text)`,

  /** The order form's customers (step 9). Capped so the widget's payload stays small. */
  FORM_CUSTOMERS: `
    SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT 200`,

  /** The order form's products (step 9). */
  FORM_PRODUCTS: `
    SELECT name, list_price::text AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 200`,

  /** $2 the product names, lower-cased. */
  FIND_PRODUCTS: `
    SELECT product_id::text AS product_id, name, list_price
      FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,

  /** $2 order_ref, $3 customer_id, $4 order_date. */
  INSERT_ORDER: `
    INSERT INTO orders (org_id, order_ref, customer_id, order_date)
    SELECT $1, $2::text, c.customer_id, $4::date
      FROM customers c WHERE c.org_id = $1 AND c.customer_id = $3::bigint
    RETURNING order_id::text AS order_id`,

  /**
   * All lines in one statement. unit_price is copied from the product's CURRENT
   * list_price: the copy on purpose from step 5, so this sale keeps its price when the
   * catalog changes. $2 order_id, $3 line numbers, $4 product ids, $5 quantities.
   */
  INSERT_ITEMS: `
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
    SELECT $1, $2::bigint, x.line_no, p.product_id, x.quantity, p.list_price
      FROM unnest($3::int[], $4::bigint[], $5::int[]) AS x(line_no, product_id, quantity)
      JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
    RETURNING line_no, unit_price`,
} as const;
