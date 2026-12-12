-- 0004: third normal form (3NF): the design the tools use.
--
-- Rule: no non-key column depends on another non-key column. Each fact is stored once,
-- in the table it describes.
-- Broken by (in the 2NF tables):
--   orders_2nf:      customer_name and customer_city depend on customer_email, not on the order.
--                    So a customer's city is stored once per order and can disagree.
--   order_lines_2nf: category depends on product_name, not on the line.
-- Fix: customers, categories and products get their own tables, and orders and
-- order_items point at them with foreign keys.
--
-- The copy we keep on purpose: order_items.unit_price repeats the product's price.
-- That breaks 3NF deliberately, because a sale must keep the price it was sold at
-- when the catalog price (products.list_price) changes later.
--
-- Every table carries org_id, and org_id is part of every primary and foreign key,
-- so no row can point at another company's row (book lesson 19.7).

CREATE TABLE categories (
  org_id      text NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text NOT NULL,
  product_id  bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  category_id bigint NOT NULL,
  list_price  numeric(12, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE customers (
  org_id      text NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email       text NOT NULL CHECK (email LIKE '%_@_%'),
  city        text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id      text NOT NULL,
  order_id    bigint GENERATED ALWAYS AS IDENTITY,
  order_ref   text NOT NULL,
  customer_id bigint NOT NULL,
  order_date  date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text NOT NULL,
  order_id   bigint NOT NULL,
  line_no    integer NOT NULL CHECK (line_no > 0),
  product_id bigint NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),  -- the copy on purpose
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the foreign keys the questions join and filter on.
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX products_category_idx ON products (org_id, category_id);

-- Move the data. Each customer keeps the city from their latest order.
INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.order_lines_2nf ORDER BY 1, 2;

-- A product's list price is the price of its latest sale.
INSERT INTO products (org_id, name, category_id, list_price)
SELECT DISTINCT ON (l.org_id, l.product_name)
       l.org_id, l.product_name, c.category_id, l.unit_price
  FROM staging.order_lines_2nf l
  JOIN staging.orders_2nf o USING (org_id, order_ref)
  JOIN categories c ON c.org_id = l.org_id AND c.name = l.category
 ORDER BY l.org_id, l.product_name, o.order_date DESC, l.line_no;

-- The insert anomaly, solved: a new catalog item with no sales yet. The flat sheet
-- had no row to put it in.
INSERT INTO products (org_id, name, category_id, list_price)
SELECT 'org_demo', 'Floor Cleaner 1L', category_id, 418
  FROM categories WHERE org_id = 'org_demo' AND name = 'Cleaning';

INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
       org_id, customer_name, customer_email, customer_city
  FROM staging.orders_2nf
 ORDER BY org_id, customer_email, order_date DESC;

INSERT INTO orders (org_id, order_ref, customer_id, order_date)
SELECT o.org_id, o.order_ref, c.customer_id, o.order_date
  FROM staging.orders_2nf o
  JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email
 ORDER BY o.org_id, o.order_ref;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
  FROM staging.order_lines_2nf l
  JOIN orders o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
  JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
