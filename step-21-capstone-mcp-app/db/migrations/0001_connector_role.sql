-- 0001: the least-privilege role the Worker connects as (through Hyperdrive).
--
--   * the owner (neondb_owner on Neon) owns the tables and runs these migrations;
--   * stockroom_connector reads and writes business rows and nothing else: it owns nothing,
--     so it can't change the schema, drop a policy or turn row-level security off.
--
-- Created here in SQL, not in the Neon console: a role made in the console joins
-- neon_superuser and gets BYPASSRLS, which skips every policy. No password here (this file
-- is public): `npm run db:connector-password -- <dev|prod>` sets it from .dev.vars.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
