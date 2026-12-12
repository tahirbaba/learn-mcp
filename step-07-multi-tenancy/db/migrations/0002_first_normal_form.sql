-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
-- Broken by: product_name, category, unit_price and quantity, which on some rows hold
-- several comma-separated values ("Black Tea 1kg, Sugar 1kg").
-- Fix: split those rows so each product gets its own row, give every line a number
-- within its order, and store prices and quantities as numbers, not text.
-- Key: (org_id, order_ref, line_no). The company is part of every key.

CREATE TABLE staging.sales_1nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  line_no        integer NOT NULL CHECK (line_no > 0),
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no)
);

INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_ref,
       row_number() OVER (PARTITION BY f.org_id, f.order_ref ORDER BY f.row_id, part.position)::integer,
       f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(part.product_name), trim(part.category),
       trim(part.unit_price)::numeric, trim(part.quantity)::integer
  FROM staging.flat_sales f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ','),
         string_to_array(f.category, ','),
         string_to_array(f.unit_price, ','),
         string_to_array(f.quantity, ',')
       ) WITH ORDINALITY AS part(product_name, category, unit_price, quantity, position);
