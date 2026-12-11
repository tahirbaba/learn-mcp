-- 0005: a function that copies the demo company's data into another company, so a
-- signed-in account has sales to ask about. Used by `npm run db:seed` and the tests.
-- It copies the flat spreadsheet (for compare_designs) and the 3NF tables, matching
-- rows by their natural keys (names, emails, order refs), because the new company's
-- rows get new IDs. It does nothing if the company already has sales.

CREATE FUNCTION copy_demo_company(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  copied integer;
BEGIN
  IF target_org IS NULL OR target_org = '' OR target_org = 'org_demo' THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company ID, not %', coalesce(target_org, 'NULL');
  END IF;
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
    (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, category, unit_price, quantity)
  SELECT target_org, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
    FROM staging.flat_sales WHERE org_id = 'org_demo' ORDER BY row_id;

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM categories WHERE org_id = 'org_demo' ORDER BY category_id;

  INSERT INTO products (org_id, name, category_id, list_price)
  SELECT target_org, p.name, tc.category_id, p.list_price
    FROM products p
    JOIN categories dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
    JOIN categories tc ON tc.org_id = target_org AND tc.name = dc.name
   WHERE p.org_id = 'org_demo' ORDER BY p.product_id;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM customers WHERE org_id = 'org_demo' ORDER BY customer_id;

  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  SELECT target_org, o.order_ref, tcu.customer_id, o.order_date
    FROM orders o
    JOIN customers dcu ON dcu.org_id = o.org_id AND dcu.customer_id = o.customer_id
    JOIN customers tcu ON tcu.org_id = target_org AND tcu.email = dcu.email
   WHERE o.org_id = 'org_demo' ORDER BY o.order_id;

  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT target_org, t_o.order_id, i.line_no, tp.product_id, i.quantity, i.unit_price
    FROM order_items i
    JOIN orders d_o ON d_o.org_id = i.org_id AND d_o.order_id = i.order_id
    JOIN orders t_o ON t_o.org_id = target_org AND t_o.order_ref = d_o.order_ref
    JOIN products dp ON dp.org_id = i.org_id AND dp.product_id = i.product_id
    JOIN products tp ON tp.org_id = target_org AND tp.name = dp.name
   WHERE i.org_id = 'org_demo';

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  RETURN copied;
END;
$$;
