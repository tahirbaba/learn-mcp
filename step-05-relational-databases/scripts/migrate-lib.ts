import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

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
