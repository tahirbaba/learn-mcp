import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

/**
 * Creates database `name` on the same server as `ownerUrl` if it doesn't exist yet (step 7:
 * the enterprise company's dedicated database). CREATE DATABASE can't run in a transaction
 * or take a $1 parameter, so the name is checked against a strict pattern first.
 */
export async function ensureDatabase(ownerUrl: string, name: string, log = console.log): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Refusing an unusual database name: ${name}`);
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rowCount) return;
    await client.query(`CREATE DATABASE ${name}`);
    log(`created database ${name}`);
  } finally {
    await client.end();
  }
}

/**
 * Applies the numbered SQL files in `dir` in order, once each, and records them in
 * schema_migrations. Each file runs in its own transaction, so a failing file changes
 * nothing and stops the run. Shared by `npm run db:migrate` and the test setup.
 */
export async function migrate(connectionString: string, dir: string, log = console.log): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name       text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed and was rolled back: ${(error as Error).message}`);
      }
      log(`applied ${file}`);
      applied.push(file);
    }
    if (applied.length === 0) log("no migrations to apply: the database is up to date");
    return applied;
  } finally {
    await client.end();
  }
}
