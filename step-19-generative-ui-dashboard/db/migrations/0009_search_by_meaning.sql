-- 0009: search by meaning (step 8, book lessons 19.13 to 19.16).
--
-- pgvector stores an embedding (a list of 1,024 numbers from bge-m3) next to the text it
-- came from, in the SAME database and under the SAME row-level security as every other
-- business row. No separate vector database to keep in step with the company's data,
-- and no second place a leak could happen.
--
--   policy_documents  one row per company document (discounts, returns, credit terms)
--   policy_passages   one row per numbered rule: its text, its line number and its embedding
--   products          + description (one plain sentence) and description_embedding
--
-- The embeddings are written later (npm run embed, or the add_policy_document tool),
-- because they come from a model on Workers AI, not from SQL.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text NOT NULL,
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  line        integer NOT NULL CHECK (line BETWEEN 1 AND 200),
  content     text NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the key AND in the foreign key, so a passage can only ever belong
  -- to a document of the same company.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- HNSW: an approximate nearest-neighbour index for cosine distance (<=>). At a few dozen
-- passages per company Postgres still scans the rows, which is cheaper; the index starts
-- to matter at tens of thousands of rows. See NOTES.md for the EXPLAIN.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);

ALTER TABLE products ADD COLUMN description text CHECK (length(description) <= 300);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- The same guard as every business table (0007): ENABLE + FORCE, USING + WITH CHECK.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- One plain sentence per sample product, for every company that has these products (the
-- demo company and every company already seeded from it). This is the one statement in a
-- migration that writes across companies, so it lifts FORCE on products for this
-- statement only, as the table's owner, inside this migration's transaction, and puts it
-- straight back. If anything fails, the whole migration (and the lift) rolls back.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products p
   SET description = d.description
  FROM (VALUES
  ('Basmati Rice 5kg', 'Long-grain aromatic rice in a 5 kg bag, for biryani, pulao and everyday family meals.'),
  ('Biscuits Family Pack', 'A large pack of sweet tea-time biscuits to share with guests or pack in school lunches.'),
  ('Black Tea 1kg', 'Strong loose black tea leaves for brewing doodh patti and morning chai.'),
  ('Desi Ghee 1kg', 'Clarified butter for frying, tadka and traditional sweets, with a rich nutty taste.'),
  ('Dish Soap 1L', 'Liquid soap that cuts grease when washing plates, pots and utensils by hand.'),
  ('Floor Cleaner 1L', 'Disinfectant liquid for mopping tiles and floors, leaves a fresh smell and kills germs.'),
  ('Green Tea 500g', 'Light, unfermented tea leaves for a hot drink after meals, often taken for digestion.'),
  ('Instant Coffee 200g', 'Coffee powder that dissolves in hot water or milk for a quick cup without a machine.'),
  ('Laundry Powder 2kg', 'Washing powder for machine or hand washing clothes, removes stains from whites and colours.'),
  ('Potato Chips Carton', 'A carton of salted crisp potato snack packets for shop counters and parties.'),
  ('Salted Nuts 250g', 'Roasted salted peanuts and mixed nuts, a crunchy snack high in protein.'),
  ('Spice Mix 100g', 'Ground blend of chilli, coriander and cumin for curries and meat dishes.'),
  ('Sugar 1kg', 'White refined sugar for sweetening tea, baking cakes and making desserts.'),
  ('Sunflower Oil 5L', 'Light cooking oil in a 5 litre can for deep frying, stir frying and salad dressing.'),
  ('Wheat Flour 10kg', 'Chakki atta for kneading dough to make roti, chapati and paratha at home.')
  ) AS d(name, description)
 WHERE p.name = d.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

-- copy_demo_company (from 0007) now copies the descriptions too, so a company seeded
-- after this migration gets them. Embeddings are not copied: npm run embed makes them.
CREATE OR REPLACE FUNCTION copy_demo_company(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  copied integer;
BEGIN
  IF target_org IS NULL OR target_org = '' OR target_org = 'org_demo' THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company ID, not %', coalesce(target_org, 'NULL');
  END IF;

  -- Phase 1: read the demo company.
  PERFORM set_config('app.tenant_id', 'org_demo', true);
  DROP TABLE IF EXISTS pg_temp.demo_flat, pg_temp.demo_categories, pg_temp.demo_products,
                       pg_temp.demo_customers, pg_temp.demo_orders, pg_temp.demo_items;

  CREATE TEMP TABLE demo_flat ON COMMIT DROP AS
  SELECT row_id, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
    FROM staging.flat_sales WHERE org_id = 'org_demo';

  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS
  SELECT category_id, name FROM categories WHERE org_id = 'org_demo';

  CREATE TEMP TABLE demo_products ON COMMIT DROP AS
  SELECT p.product_id, p.name, c.name AS category, p.list_price, p.description
    FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = 'org_demo';

  CREATE TEMP TABLE demo_customers ON COMMIT DROP AS
  SELECT customer_id, name, email, city FROM customers WHERE org_id = 'org_demo';

  CREATE TEMP TABLE demo_orders ON COMMIT DROP AS
  SELECT o.order_id, o.order_ref, cu.email, o.order_date
    FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
   WHERE o.org_id = 'org_demo';

  CREATE TEMP TABLE demo_items ON COMMIT DROP AS
  SELECT o.order_ref, i.line_no, p.name AS product, i.quantity, i.unit_price
    FROM order_items i
    JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
   WHERE i.org_id = 'org_demo';

  -- Phase 2: write the target company. From here on only its rows are visible.
  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
    (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, category, unit_price, quantity)
  SELECT target_org, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
    FROM demo_flat ORDER BY row_id;

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM demo_categories ORDER BY category_id;

  INSERT INTO products (org_id, name, category_id, list_price, description)
  SELECT target_org, d.name, c.category_id, d.list_price, d.description
    FROM demo_products d JOIN categories c ON c.org_id = target_org AND c.name = d.category
   ORDER BY d.product_id;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM demo_customers ORDER BY customer_id;

  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  SELECT target_org, d.order_ref, c.customer_id, d.order_date
    FROM demo_orders d JOIN customers c ON c.org_id = target_org AND c.email = d.email
   ORDER BY d.order_id;

  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT target_org, o.order_id, d.line_no, p.product_id, d.quantity, d.unit_price
    FROM demo_items d
    JOIN orders o ON o.org_id = target_org AND o.order_ref = d.order_ref
    JOIN products p ON p.org_id = target_org AND p.name = d.product;

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  RETURN copied;
END;
$$;

-- CREATE OR REPLACE keeps the old grants, but say it again so this file stands alone.
REVOKE ALL ON FUNCTION copy_demo_company(text) FROM PUBLIC;

