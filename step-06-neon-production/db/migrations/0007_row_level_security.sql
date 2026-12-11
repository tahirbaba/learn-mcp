-- 0007: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- The tools already filter every query by org_id. This is the second guard, for the day
-- a query forgets: Postgres itself hides other companies' rows and refuses to write them.
--
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, so no role we connect as skips them
--           by accident (the owner still could turn them off, which is why the Worker
--           uses stockroom_connector, which owns nothing).
--   USING       which existing rows a query may see, update or delete.
--   WITH CHECK  which rows a query may write: an INSERT or UPDATE for another company fails.
--
-- The company comes from current_setting('app.tenant_id', true). Each tool call sets it
-- for its own transaction only, with set_config('app.tenant_id', $1, true), from the
-- verified token (src/db/tenant.ts). The `true` (missing_ok) makes an unset company
-- read as NULL (or '' on a connection that set it before), so the comparison is never
-- true: a query with no company sees no rows and can write none. It fails closed.
--
-- The policies are for all roles (no TO clause), not only the connector, so the owner's
-- seed script must set the company too: see copy_demo_company below.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.products', 'public.customers', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
  ] LOOP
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

-- TRUNCATE ignores row-level security (it empties the table for every company at once),
-- so no role keeps the right: not the connector (never granted) and not the owner.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, CURRENT_USER;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, CURRENT_USER;

-- copy_demo_company again, rewritten for row-level security. It still runs with the
-- caller's rights (no SECURITY DEFINER, which would run as the owner and is one of the
-- gaps lesson 19.10 closes). Because it now sees only one company at a time, it works in
-- two phases inside the caller's transaction:
--   1. as org_demo, copy the demo rows into temporary tables (no policies on those);
--   2. as the target company, insert them with the target's new IDs.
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
  SELECT p.product_id, p.name, c.name AS category, p.list_price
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

  INSERT INTO products (org_id, name, category_id, list_price)
  SELECT target_org, d.name, c.category_id, d.list_price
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
