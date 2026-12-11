/**
 * npm run db:migrate
 * Applies db/migrations/*.sql to the database in DATABASE_URL (read from .dev.vars).
 * Point DATABASE_URL at the Neon branch you mean to change before you run it.
 */
import { fileURLToPath } from "node:url";
import { migrate } from "./migrate-lib.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Put your Neon connection string in .dev.vars (never commit it).");
  process.exit(1);
}
console.log(`migrating ${new URL(url).host}${new URL(url).pathname}`);
// fileURLToPath handles Windows drive letters and spaces in folder names.
await migrate(url, fileURLToPath(new URL("../db/migrations", import.meta.url).href));
