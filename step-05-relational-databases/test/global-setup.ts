import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../scripts/migrate-lib.ts";

/**
 * Runs once, in Node, before the tests. It rebuilds the test database from scratch and
 * applies every migration, so the tests check the real SQL against a real Postgres.
 * It wipes that database, which is why it uses TEST_DATABASE_URL and refuses to run
 * when it is the same as DATABASE_URL.
 */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    console.warn("\nTEST_DATABASE_URL is not set: the sales database tests are skipped (see .dev.vars.example).\n");
    return;
  }
  if (url === process.env.DATABASE_URL) {
    throw new Error("TEST_DATABASE_URL must not be your DATABASE_URL: the tests wipe the test database.");
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  } finally {
    await client.end();
  }
  await migrate(url, fileURLToPath(new URL("../db/migrations", import.meta.url).href), () => {});
}
