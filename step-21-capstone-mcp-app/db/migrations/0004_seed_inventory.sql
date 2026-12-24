-- 0004: sample data for a company, so a new company (and every test) has a stockroom to
-- work with. Two variants, so two sample companies look different:
--   'a'  a Karachi grocery wholesaler
--   'b'  a Lahore household and electronics shop
--
-- seed_inventory runs with the CALLER's rights (no SECURITY DEFINER) and sets the company
-- for its own transaction, so row-level security still applies to every row it writes.
-- Only the owner's seed script and the tests run it: the connector may not.

CREATE OR REPLACE FUNCTION seed_inventory(target_org text, variant text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  made integer;
BEGIN
  IF target_org IS NULL OR target_org = '' THEN
    RAISE EXCEPTION 'seed_inventory needs a company ID';
  END IF;
  IF variant NOT IN ('a', 'b') THEN
    RAISE EXCEPTION 'variant must be a or b, not %', variant;
  END IF;
  PERFORM set_config('app.tenant_id', target_org, true);

  CREATE TEMP TABLE seed_products (sku text, name text, category text, unit text, unit_cost numeric, reorder_point int, reorder_qty int, supplier text, received int, sold int) ON COMMIT DROP;

  IF variant = 'a' THEN
    INSERT INTO categories (org_id, name) VALUES (target_org, 'Rice and grains'), (target_org, 'Tea and drinks'), (target_org, 'Cooking oil'), (target_org, 'Spices');
    INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms) VALUES
      (target_org, 'Indus Grain Traders', 'orders@indusgrain.example', '+92 21 555 0101', 5, 'Net 30. Returns of sealed bags within 14 days.'),
      (target_org, 'Margalla Tea Co', 'sales@margallatea.example', '+92 51 555 0102', 7, 'Net 15. 2% discount for payment within 7 days.'),
      (target_org, 'Sindh Oils Ltd', 'supply@sindhoils.example', '+92 21 555 0103', 10, 'Cash on delivery. No returns on opened tins.');
    INSERT INTO seed_products VALUES
      ('RICE-BAS-5', 'Basmati Rice 5kg', 'Rice and grains', 'pack', 1450, 40, 100, 'Indus Grain Traders', 220, 205),
      ('RICE-SEL-10', 'Sella Rice 10kg', 'Rice and grains', 'pack', 2600, 20, 50, 'Indus Grain Traders', 90, 60),
      ('ATTA-10', 'Chakki Atta 10kg', 'Rice and grains', 'pack', 1350, 30, 80, 'Indus Grain Traders', 150, 148),
      ('TEA-GRN-500', 'Green Tea 500g', 'Tea and drinks', 'pack', 650, 25, 60, 'Margalla Tea Co', 120, 70),
      ('TEA-BLK-950', 'Black Tea 950g', 'Tea and drinks', 'pack', 1250, 30, 60, 'Margalla Tea Co', 160, 140),
      ('OIL-CAN-5', 'Canola Oil 5L', 'Cooking oil', 'carton', 2900, 15, 40, 'Sindh Oils Ltd', 80, 75),
      ('GHEE-1', 'Banaspati Ghee 1kg', 'Cooking oil', 'pcs', 560, 50, 120, 'Sindh Oils Ltd', 300, 180),
      ('SPC-CHL-200', 'Red Chilli Powder 200g', 'Spices', 'pack', 240, 40, 100, 'Indus Grain Traders', 200, 60),
      ('SPC-HLD-200', 'Turmeric Powder 200g', 'Spices', 'pack', 210, 40, 100, 'Indus Grain Traders', 180, 40),
      ('SUGAR-1', 'Sugar 1kg', 'Rice and grains', 'pack', 155, 100, 300, 'Indus Grain Traders', 600, 600);
  ELSE
    INSERT INTO categories (org_id, name) VALUES (target_org, 'Cleaning'), (target_org, 'Kitchen'), (target_org, 'Electrical');
    INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms) VALUES
      (target_org, 'Ravi Home Supplies', 'orders@ravihome.example', '+92 42 555 0201', 4, 'Net 30. Damaged goods replaced within 7 days.'),
      (target_org, 'Punjab Electricals', 'trade@punjabelec.example', '+92 42 555 0202', 12, 'Advance payment. 6-month warranty on bulbs and fans.');
    INSERT INTO seed_products VALUES
      ('CLN-DET-1', 'Detergent 1kg', 'Cleaning', 'pack', 420, 30, 80, 'Ravi Home Supplies', 160, 150),
      ('CLN-DSH-500', 'Dishwash Liquid 500ml', 'Cleaning', 'pcs', 260, 40, 100, 'Ravi Home Supplies', 200, 120),
      ('CLN-MOP', 'Floor Mop', 'Cleaning', 'pcs', 650, 10, 25, 'Ravi Home Supplies', 40, 12),
      ('KIT-PAN-24', 'Non-stick Pan 24cm', 'Kitchen', 'pcs', 2300, 8, 20, 'Ravi Home Supplies', 30, 26),
      ('KIT-FLASK-1', 'Thermos Flask 1L', 'Kitchen', 'pcs', 1700, 6, 15, 'Ravi Home Supplies', 25, 9),
      ('ELC-LED-12', 'LED Bulb 12W', 'Electrical', 'box', 3200, 10, 30, 'Punjab Electricals', 60, 58),
      ('ELC-FAN-56', 'Ceiling Fan 56in', 'Electrical', 'pcs', 9800, 4, 10, 'Punjab Electricals', 15, 11),
      ('ELC-EXT-4', 'Extension Board 4-way', 'Electrical', 'pcs', 900, 15, 40, 'Punjab Electricals', 70, 70);
  END IF;

  INSERT INTO products (org_id, sku, name, category_id, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
  SELECT target_org, sp.sku, sp.name, c.category_id, sp.unit, sp.unit_cost, sp.reorder_point, sp.reorder_qty, s.supplier_id
    FROM seed_products sp
    JOIN categories c ON c.org_id = target_org AND c.name = sp.category
    JOIN suppliers s ON s.org_id = target_org AND s.name = sp.supplier;

  -- Stock in, 45 days ago; sales out, 10 days ago. On hand = received - sold.
  INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, occurred_at)
  SELECT target_org, p.product_id, sp.received, 'receipt', 'Opening stock', 'seed', now() - interval '45 days'
    FROM seed_products sp JOIN products p ON p.org_id = target_org AND p.sku = sp.sku;
  INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, occurred_at)
  SELECT target_org, p.product_id, -sp.sold, 'sale', 'Sales this month', 'seed', now() - interval '10 days'
    FROM seed_products sp JOIN products p ON p.org_id = target_org AND p.sku = sp.sku
   WHERE sp.sold > 0;

  SELECT count(*) INTO made FROM seed_products;
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION seed_inventory(text, text) FROM PUBLIC;
