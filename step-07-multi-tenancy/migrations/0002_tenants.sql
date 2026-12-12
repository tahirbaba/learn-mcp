-- 0002 (step 7): where each company's business data lives.
--
-- One row per company that is NOT on the default. A company with no row is on the
-- shared tier: the shared tables in the shared Neon database, behind HYPERDRIVE, kept
-- apart by row-level security. An enterprise company gets a row saying "dedicated" and
-- which Hyperdrive binding reaches its own database.
--
-- Only the operator writes this table (with a cf d1 query, see NOTES.md). No tool,
-- page or API route changes it, and the tenant module refuses any binding name it does
-- not know, so a bad row fails closed instead of reaching someone else's database.
CREATE TABLE "tenant" (
  "organizationId"  text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier"            text NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'dedicated')),
  "databaseBinding" text NOT NULL DEFAULT 'HYPERDRIVE' CHECK ("databaseBinding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "createdAt"       text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- The two must agree: shared means the shared database, dedicated means a dedicated one.
  CHECK (("tier" = 'shared') = ("databaseBinding" = 'HYPERDRIVE'))
);
