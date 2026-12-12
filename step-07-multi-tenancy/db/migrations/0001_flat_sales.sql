-- 0001: load the flat spreadsheet, exactly as Stockroom's customer sent it.
--
-- One row per order line, and every row repeats the customer's name, email and city
-- and the product's name, category and price. A few rows cram several products into
-- one cell ("Green Tea 500g, Sugar 1kg"), which is what a spreadsheet export often does.
-- The spreadsheet's cells are text, so prices and quantities are text here too.
--
-- The data belongs to a demo company, 'org_demo'. Every business row carries org_id
-- (the company from step 4); the seed script copies the demo data into your company.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL,   -- may hold several products: "A, B"
  category       text NOT NULL,   -- one per product, in the same order
  unit_price     text NOT NULL,   -- one per product, in rupees
  quantity       text NOT NULL    -- one per product
);

-- A year (2025) of sales, generated the same way every time so results are repeatable.
WITH customers (i, name, email, city) AS (
  VALUES
    (1,  'Karachi Foods',       'orders@karachifoods.example',    'Karachi'),
    (2,  'Lahore Mart',         'buying@lahoremart.example',      'Lahore'),
    (3,  'Islamabad Grocers',   'hello@isbgrocers.example',       'Islamabad'),
    (4,  'Peshawar Traders',    'sales@peshawartraders.example',  'Peshawar'),
    (5,  'Quetta Wholesale',    'info@quettawholesale.example',   'Quetta'),
    (6,  'Multan Stores',       'team@multanstores.example',      'Multan'),
    (7,  'Faisalabad Retail',   'ops@fsdretail.example',          'Faisalabad'),
    (8,  'Hyderabad Mart',      'orders@hydmart.example',         'Hyderabad'),
    (9,  'Sialkot Supplies',    'buy@sialkotsupplies.example',    'Sialkot'),
    (10, 'Ali Traders',         'ali@alitraders.example',         'Rawalpindi'),
    (11, 'Gujranwala Bazaar',   'info@grwbazaar.example',         'Gujranwala'),
    (12, 'Sukkur Distributors', 'sales@sukkurdist.example',       'Sukkur')
),
products (i, name, category, price) AS (
  VALUES
    (1,  'Green Tea 500g',        'Beverages', 650),
    (2,  'Black Tea 1kg',         'Beverages', 1200),
    (3,  'Instant Coffee 200g',   'Beverages', 950),
    (4,  'Basmati Rice 5kg',      'Staples',   2100),
    (5,  'Sugar 1kg',             'Staples',   160),
    (6,  'Wheat Flour 10kg',      'Staples',   1450),
    (7,  'Sunflower Oil 5L',      'Cooking',   2600),
    (8,  'Desi Ghee 1kg',         'Cooking',   2200),
    (9,  'Spice Mix 100g',        'Cooking',   180),
    (10, 'Biscuits Family Pack',  'Snacks',    350),
    (11, 'Salted Nuts 250g',      'Snacks',    800),
    (12, 'Potato Chips Carton',   'Snacks',    1500),
    (13, 'Dish Soap 1L',          'Cleaning',  420),
    (14, 'Laundry Powder 2kg',    'Cleaning',  900)
),
orders AS (
  SELECT n,
         'SO-2025-' || lpad(n::text, 4, '0') AS order_ref,
         date '2025-01-02' + n * 2 AS order_date,
         -- Sukkur Distributors orders exactly once (order 97): the delete anomaly needs that.
         CASE WHEN n = 97 THEN 12 ELSE (n * 7) % 11 + 1 END AS customer_i
    FROM generate_series(1, 180) AS n
),
lines AS (
  SELECT o.*, k AS line_no,
         (o.n * 5 + k * 3) % 14 + 1 AS product_i,
         1 + (o.n + k * 4) % 10 AS quantity
    FROM orders o
   CROSS JOIN LATERAL generate_series(1, 1 + o.n % 3) AS k
),
priced AS (
  SELECT l.n, l.order_ref, l.order_date, l.line_no, l.quantity,
         c.name AS customer_name, c.email AS customer_email,
         -- Ali Traders moved to Islamabad in September, but older rows still say Rawalpindi.
         CASE WHEN c.i = 10 AND l.order_date >= date '2025-09-01' THEN 'Islamabad' ELSE c.city END AS customer_city,
         p.name AS product_name, p.category,
         -- Prices went up 10% on 1 July 2025.
         CASE WHEN l.order_date >= date '2025-07-01' THEN round(p.price * 1.1) ELSE p.price END AS unit_price
    FROM lines l
    JOIN customers c ON c.i = l.customer_i
    JOIN products p ON p.i = l.product_i
)
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT 'org_demo', order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity
  FROM (
    -- Most orders: one row per line.
    SELECT order_ref, line_no, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price::text AS unit_price, quantity::text AS quantity
      FROM priced
     WHERE n % 25 <> 0
    UNION ALL
    -- Every 25th order: all its lines squeezed into one row, comma-separated (breaks 1NF).
    SELECT order_ref, 1, order_date, customer_name, customer_email, customer_city,
           string_agg(product_name, ', ' ORDER BY line_no),
           string_agg(category, ', ' ORDER BY line_no),
           string_agg(unit_price::text, ', ' ORDER BY line_no),
           string_agg(quantity::text, ', ' ORDER BY line_no)
      FROM priced
     WHERE n % 25 = 0
     GROUP BY order_ref, order_date, customer_name, customer_email, customer_city
  ) AS rows_as_sent
 ORDER BY order_ref, line_no;
