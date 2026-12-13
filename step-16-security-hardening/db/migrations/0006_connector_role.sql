-- 0006: the least-privilege role the Worker connects as (through Hyperdrive).
--
-- Two roles from now on:
--   * the owner (neondb_owner on Neon) owns the tables and runs these migrations;
--   * stockroom_connector can read and write business rows, and nothing else: it owns
--     nothing, so it can't change the schema, drop a policy or turn row-level security off.
--
-- It is created here in SQL, not in the Neon console, on purpose: a role made in the
-- console or the API joins neon_superuser and gets BYPASSRLS, which skips every policy.
-- NOBYPASSRLS is written out so a reader can see it; a test reads rolbypassrls to prove it.
--
-- No password here: this file is public. `npm run db:connector-password -- <dev|prod>`
-- sets it from CONNECTOR_PASSWORD in your git-ignored .dev.vars.
--
-- A role belongs to the whole Postgres cluster, not to one database, so this file
-- creates it only if it doesn't exist yet (the tests rebuild their database many times).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Reach the schemas, nothing more. Nobody but the owner may create objects in public.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- The business tables the tools use. Identity columns need no sequence grant:
-- Postgres fills them in for anyone allowed to INSERT.
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, products, customers, orders, order_items TO stockroom_connector;

-- compare_designs reads the original spreadsheet; nothing writes it at run time.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- The seeding function copies one company's rows into another. Only the owner's
-- seed script may run it, never the Worker.
REVOKE ALL ON FUNCTION copy_demo_company(text) FROM PUBLIC;
