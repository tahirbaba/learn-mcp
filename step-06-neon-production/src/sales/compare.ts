import type { Db } from "../db/tenant";

/**
 * compare_designs: the same question asked of the flat spreadsheet (staging.flat_sales)
 * and of the normalized tables, for the caller's company only ($1).
 */
export const COMPARE_TOPICS = ["customer_cities", "product_prices", "total_revenue"] as const;
export type CompareTopic = (typeof COMPARE_TOPICS)[number];

export type Comparison = {
  topic: CompareTopic;
  flat: Record<string, unknown>[];
  normalized: Record<string, unknown>[];
  anomalies: string[];
  explanation: string;
};

/**
 * Every query compare_designs runs, in one place so the query check in
 * test/query-check.test.ts can read them. $1 is always the caller's company.
 */
export const COMPARE_SQL = {
  CITIES_FLAT: `SELECT customer_name AS customer, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
              count(*)::int AS rows
         FROM staging.flat_sales WHERE org_id = $1
        GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1 ORDER BY customer`,
  CITIES_NORMALIZED: `SELECT name AS customer, city FROM customers
        WHERE org_id = $1 AND name = ANY($2::text[]) ORDER BY name`,
  PRICES_FLAT: `SELECT product_name AS product, array_agg(DISTINCT unit_price ORDER BY unit_price) AS prices_seen,
              count(*)::int AS rows
         FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'
        GROUP BY product_name HAVING count(DISTINCT unit_price) > 1 ORDER BY product LIMIT 20`,
  PRICES_NORMALIZED: `SELECT p.name AS product, p.list_price, array_agg(DISTINCT i.unit_price ORDER BY i.unit_price) AS sale_prices
         FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        WHERE p.org_id = $1 GROUP BY p.name, p.list_price ORDER BY p.name LIMIT 20`,
  REVENUE_FLAT: `SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE product_name LIKE '%,%')::int AS rows_with_several_products,
            coalesce(sum(unit_price::numeric * quantity::numeric) FILTER (WHERE product_name NOT LIKE '%,%'), 0)::numeric(14,2)
              AS revenue_summing_single_value_rows
       FROM staging.flat_sales WHERE org_id = $1`,
  REVENUE_NORMALIZED: `SELECT count(*)::int AS order_lines, coalesce(sum(quantity * unit_price), 0)::numeric(14,2) AS revenue
       FROM order_items WHERE org_id = $1`,
} as const;

export async function compare(client: Db, orgId: string, topic: CompareTopic): Promise<Comparison> {
  if (topic === "customer_cities") {
    const flat = await client.query(
      COMPARE_SQL.CITIES_FLAT,
      [orgId],
    );
    const normalized = await client.query(
      COMPARE_SQL.CITIES_NORMALIZED,
      [orgId, flat.rows.map((r) => r.customer)],
    );
    return {
      topic,
      flat: flat.rows,
      normalized: normalized.rows,
      anomalies: flat.rows.map(
        (r) => `Update anomaly: ${r.customer} has ${r.cities.length} different cities (${r.cities.join(", ")}) across ${r.rows} rows of the spreadsheet.`,
      ),
      explanation:
        "The spreadsheet repeats a customer's city on every order line. When the customer moved, only the newer rows got the new city, so the same customer now has two cities. In the normalized design the city is stored once, in customers, so there is one answer and one place to change it.",
    };
  }

  if (topic === "product_prices") {
    const flat = await client.query(
      COMPARE_SQL.PRICES_FLAT,
      [orgId],
    );
    const normalized = await client.query(
      COMPARE_SQL.PRICES_NORMALIZED,
      [orgId],
    );
    return {
      topic,
      flat: flat.rows,
      normalized: normalized.rows,
      anomalies: [
        `${flat.rows.length} products show more than one price in the spreadsheet, and it can't tell you which one is the current catalog price.`,
      ],
      explanation:
        "In the spreadsheet a price is just text on each row, so a price rise leaves two prices with no way to know which is current. The normalized design keeps the current catalog price once (products.list_price) and also keeps the price each sale was made at (order_items.unit_price): a copy on purpose, so old sales keep their real price after the catalog changes.",
    };
  }

  // total_revenue
  const flat = await client.query(
    COMPARE_SQL.REVENUE_FLAT,
    [orgId],
  );
  const normalized = await client.query(
    COMPARE_SQL.REVENUE_NORMALIZED,
    [orgId],
  );
  const missed = Number(normalized.rows[0]?.revenue ?? 0) - Number(flat.rows[0]?.revenue_summing_single_value_rows ?? 0);
  return {
    topic,
    flat: flat.rows,
    normalized: normalized.rows,
    anomalies: [
      `${flat.rows[0]?.rows_with_several_products ?? 0} spreadsheet rows hold several products in one cell ("A, B"), so a simple SUM can't read them. Leaving them out misses ${missed.toFixed(2)} in revenue.`,
    ],
    explanation:
      "A cell with several values breaks first normal form: unit_price '1200, 160' is not a number, so totals either fail or skip those rows. After 1NF every line is its own row with a numeric price and quantity, so the normalized total counts every sale.",
  };
}
