/**
 * npm run d1:apply -- <D1 database ID>
 * Applies migrations/*.sql to the REMOTE D1 sign-in database, the same way
 * `cf d1 migrations apply` does: each file runs once, and its name is recorded in the
 * d1_migrations table (the table and format cf uses, so the two stay interchangeable).
 *
 * Why it exists: on the second account, `cf d1 migrations apply` kept failing with
 * "fetch failed" while `cf d1 list` and `cf d1 query` worked. This runs each file through
 * `cf d1 query --sql`, handing the SQL to cf directly (no shell), so nothing gets mangled
 * by Command Prompt's quoting.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const id = process.argv[2];
if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
  console.error("Usage: npm run d1:apply -- <D1 database ID>");
  process.exit(1);
}
const cf = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url).href);
const dir = fileURLToPath(new URL("../migrations", import.meta.url).href);

/** Runs SQL on the remote database and returns cf's JSON output. Stops on any error. */
function query(sql: string): string {
  const result = spawnSync(process.execPath, [cf, "d1", "query", id!, "--sql", sql], { encoding: "utf8" });
  if (result.status !== 0) {
    console.error(result.stdout, result.stderr);
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}

query(`CREATE TABLE IF NOT EXISTS "d1_migrations"(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`);
const applied = query(`SELECT name FROM "d1_migrations" ORDER BY id`);

for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  if (applied.includes(`"${file}"`)) {
    console.log(`already applied ${file}`);
    continue;
  }
  const sql = readFileSync(`${dir}/${file}`, "utf8");
  query(`${sql}\nINSERT INTO "d1_migrations" (name) VALUES ('${file.replace(/'/g, "''")}');`);
  console.log(`applied ${file}`);
}
