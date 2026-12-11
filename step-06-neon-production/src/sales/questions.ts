/**
 * The ten business questions. Each is a fixed, reviewed, parameterized query.
 * $1 is ALWAYS the caller's company (org_id from the verified token); the model
 * never supplies SQL or a company. Optional parameters are $2 (year) and $3 (limit).
 */
export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "orders_per_month",
  "inactive_customers",
  "unsold_products",
  "sold_below_list_price",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

type Question = { describe: string; sql: string };

/** The latest year with sales, used when the model doesn't give a year. */
export const LATEST_YEAR_SQL = "SELECT max(extract(year FROM order_date))::int AS y FROM orders WHERE org_id = $1";

// Revenue is quantity × the price on the order line (what the customer paid), never list_price.
export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    describe: "Revenue for each month of the year",
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 sum(i.quantity * i.unit_price)::numeric(14,2) AS revenue
            FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2
           GROUP BY 1 ORDER BY 1 LIMIT $3`,
  },
  top_products: {
    describe: "Products ranked by revenue",
    sql: `SELECT p.name AS product, sum(i.quantity)::int AS units,
                 sum(i.quantity * i.unit_price)::numeric(14,2) AS revenue
            FROM order_items i
            JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
            JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
           WHERE i.org_id = $1 AND extract(year FROM o.order_date) = $2
           GROUP BY p.name ORDER BY revenue DESC, product LIMIT $3`,
  },
  best_customers: {
    describe: "Customers ranked by how much they spent",
    sql: `SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders,
                 sum(i.quantity * i.unit_price)::numeric(14,2) AS spent
            FROM customers c
            JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE c.org_id = $1 AND extract(year FROM o.order_date) = $2
           GROUP BY c.customer_id, c.name, c.city ORDER BY spent DESC, customer LIMIT $3`,
  },
  revenue_by_category: {
    describe: "Revenue for each product category",
    sql: `SELECT cat.name AS category, sum(i.quantity * i.unit_price)::numeric(14,2) AS revenue
            FROM order_items i
            JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
            JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
            JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
           WHERE i.org_id = $1 AND extract(year FROM o.order_date) = $2
           GROUP BY cat.name ORDER BY revenue DESC LIMIT $3`,
  },
  revenue_by_city: {
    describe: "Revenue by the customer's current city",
    sql: `SELECT c.city, sum(i.quantity * i.unit_price)::numeric(14,2) AS revenue
            FROM customers c
            JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
            JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE c.org_id = $1 AND extract(year FROM o.order_date) = $2
           GROUP BY c.city ORDER BY revenue DESC LIMIT $3`,
  },
  average_order_value: {
    describe: "Number of orders, total revenue and average order value",
    sql: `SELECT count(*)::int AS orders, coalesce(sum(total), 0)::numeric(14,2) AS revenue,
                 coalesce(avg(total), 0)::numeric(14,2) AS average_order_value
            FROM (SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
                    FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
                   WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2
                   GROUP BY o.order_id) AS per_order
           LIMIT $3`,
  },
  orders_per_month: {
    describe: "How many orders were placed each month",
    sql: `SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month, count(*)::int AS orders
            FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2
           GROUP BY 1 ORDER BY 1 LIMIT $3`,
  },
  inactive_customers: {
    describe: "Customers with no order in the last 90 days of the year",
    sql: `SELECT c.name AS customer, c.city, max(o.order_date)::text AS last_order
            FROM customers c
            LEFT JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
           WHERE c.org_id = $1
           GROUP BY c.customer_id, c.name, c.city
          HAVING max(o.order_date) IS NULL
              OR max(o.order_date) < make_date($2::int, 12, 31) - 90
           ORDER BY last_order NULLS FIRST LIMIT $3`,
  },
  unsold_products: {
    describe: "Catalog products that have never been sold",
    sql: `SELECT p.name AS product, cat.name AS category, p.list_price
            FROM products p
            JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
           WHERE p.org_id = $1 AND $2::int IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
           ORDER BY p.name LIMIT $3`,
  },
  sold_below_list_price: {
    describe: "Products sold during the year at less than today's list price (sales before a price rise)",
    sql: `SELECT p.name AS product, p.list_price, min(i.unit_price) AS lowest_sale_price,
                 count(*)::int AS lines_below_list
            FROM order_items i
            JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
            JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
           WHERE i.org_id = $1 AND extract(year FROM o.order_date) = $2 AND i.unit_price < p.list_price
           GROUP BY p.name, p.list_price ORDER BY lines_below_list DESC, product LIMIT $3`,
  },
};
