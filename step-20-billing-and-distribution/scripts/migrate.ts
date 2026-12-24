/**
 * npm run db:migrate -- dev    (or: -- prod)
 * Applies db/migrations/*.sql, as the owner role, to EVERY tenant database on the branch
 * you name: the shared one and the enterprise company's dedicated one (created here the
 * first time). The same numbered migrations everywhere, so every tenant database has the
 * same tables, roles, grants and row-level security. If one database fails, it stops, and
 * running it again picks up where it left off (each file is applied once per database).
 */
import { fileURLToPath } from "node:url";
import { ensureDatabase, migrate } from "./migrate-lib.ts";
import { DEDICATED_DATABASE, ownerUrl, tenantDatabases } from "./target.ts";

const { url } = ownerUrl("npm run db:migrate -- <dev|prod|staging>");
// fileURLToPath handles Windows drive letters and spaces in folder names.
const dir = fileURLToPath(new URL("../db/migrations", import.meta.url).href);

await ensureDatabase(url, DEDICATED_DATABASE);
for (const db of tenantDatabases(url)) {
  console.log(`\n${db.name} database (${new URL(db.url).pathname.slice(1)}):`);
  await migrate(db.url, dir);
}
