-- 0002: Stockroom Inventory's business data, normalized to third normal form.
--
--   categories            a product's group (one row per name per company)
--   suppliers             who the company buys from, with lead time and terms
--   products              what it stocks: SKU, unit, cost, reorder point and quantity, and
--                         its preferred supplier
--   stock_movements       every change to stock, signed (+ in, - out). Stock on hand is the
--                         SUM, never a stored number that could drift from the movements.
--   purchase_orders       an order to a supplier and its status
--   purchase_order_lines  what each order asks for, with the cost agreed at the time
--
-- 3NF: every non-key column depends on the key, the whole key and nothing but the key.
-- A supplier's name lives only in suppliers, a product's cost only in products (and the
-- agreed cost is copied to the PO line on purpose: it is a fact about that order).
--
-- Every table has org_id. Foreign keys include org_id, so a row can only point at a row of
-- the SAME company (a product can't name another company's supplier, even by mistake).
-- Row-level security is forced on every table, with USING and WITH CHECK.

CREATE TABLE categories (
  org_id       text NOT NULL,
  category_id  integer GENERATED ALWAYS AS IDENTITY,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE suppliers (
  org_id          text NOT NULL,
  supplier_id     integer GENERATED ALWAYS AS IDENTITY,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text CHECK (email IS NULL OR length(email) <= 200),
  phone           text CHECK (phone IS NULL OR length(phone) <= 40),
  lead_time_days  integer CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 1 AND 120),
  -- Free text the supplier gives (payment and return terms). Outsider-written: tools
  -- return it as data, with the untrusted-data notice.
  terms           text NOT NULL DEFAULT '' CHECK (length(terms) <= 1000),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id                 text NOT NULL,
  product_id             integer GENERATED ALWAYS AS IDENTITY,
  sku                    text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  category_id            integer NOT NULL,
  unit                   text NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'box', 'carton', 'kg', 'litre', 'pack')),
  unit_cost              numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point          integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty            integer NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  preferred_supplier_id  integer,
  active                 boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_orders (
  org_id            text NOT NULL,
  po_id             integer GENERATED ALWAYS AS IDENTITY,
  -- The number people see (PO-0001), counted per company, so it reveals nothing about
  -- other companies' volume.
  po_number         integer NOT NULL CHECK (po_number > 0),
  supplier_id       integer NOT NULL,
  status            text NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'received', 'cancelled')),
  note              text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  approved_by       text,
  approved_at       timestamptz,
  received_by       text,
  received_at       timestamptz,
  cancelled_reason  text CHECK (cancelled_reason IS NULL OR length(cancelled_reason) <= 300),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_order_lines (
  org_id      text NOT NULL,
  po_id       integer NOT NULL,
  line_no     integer NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id  integer NOT NULL,
  quantity    integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost   numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id       text NOT NULL,
  movement_id  bigint GENERATED ALWAYS AS IDENTITY,
  product_id   integer NOT NULL,
  quantity     integer NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -100000 AND 100000),
  kind         text NOT NULL CHECK (kind IN ('receipt', 'sale', 'adjustment', 'count')),
  -- Staff-written. Returned as data, with the untrusted-data notice.
  note         text NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  po_id        integer,
  created_by   text NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE INDEX stock_movements_product ON stock_movements (org_id, product_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

-- Movements and PO lines are history: the connector may add them, never change or delete.
GRANT SELECT, INSERT, UPDATE ON categories, suppliers, products, purchase_orders TO stockroom_connector;
GRANT SELECT, INSERT ON purchase_order_lines, stock_movements TO stockroom_connector;
REVOKE TRUNCATE ON categories, suppliers, products, purchase_orders, purchase_order_lines, stock_movements FROM PUBLIC, CURRENT_USER;

-- TRUNCATE ignores row-level security (it empties the table for every company at once),
-- so no role keeps it, the owner included (schema_migrations too).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, CURRENT_USER;
