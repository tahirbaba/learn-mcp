-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the WHOLE key.
-- Broken by: sales_1nf's key is (org_id, order_ref, line_no), but order_date,
-- customer_name, customer_email and customer_city depend only on the order
-- (org_id, order_ref), not on the line. So they repeat on every line of an order.
-- Fix: move the order-level facts into orders_2nf, keyed by the order, and keep only
-- line-level facts in order_lines_2nf.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_ref    text NOT NULL,
  line_no      integer NOT NULL CHECK (line_no > 0),
  product_name text NOT NULL,
  category     text NOT NULL,
  unit_price   numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

-- Every line of an order carries the same order facts, so any one line will do.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_ref)
       org_id, order_ref, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf
 ORDER BY org_id, order_ref, line_no;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, line_no, product_name, category, unit_price, quantity
  FROM staging.sales_1nf;
