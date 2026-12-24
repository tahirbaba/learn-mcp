import { fileURLToPath } from "node:url";
import pg from "pg";
import { ensureDatabase, migrate } from "../scripts/migrate-lib.ts";

/**
 * Runs once, in Node, before the tests. It rebuilds the test database from scratch as its
 * owner and applies every migration, so the tests check the real SQL, role and policies
 * against a real Postgres. It wipes that database, which is why it uses TEST_DATABASE_URL
 * and refuses to run when it is one of the owner URLs the db:* scripts use.
 */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    console.warn("\nTEST_DATABASE_URL is not set: the inventory database tests are skipped (see .dev.vars.example).\n");
    return;
  }
  if (url === process.env.DEV_OWNER_DATABASE_URL || url === process.env.PROD_OWNER_DATABASE_URL) {
    throw new Error("TEST_DATABASE_URL must not be your dev or prod branch: the tests wipe the test database.");
  }
  // Step 7: two tenant databases, like a real branch: the shared one and a dedicated one.
  const enterpriseUrl = process.env.TEST_ENTERPRISE_DATABASE_URL ?? "";
  await ensureDatabase(url, new URL(enterpriseUrl).pathname.slice(1), () => {});
  for (const dbUrl of [url, enterpriseUrl]) {
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS staging CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    } finally {
      await client.end();
    }
    await migrate(dbUrl, fileURLToPath(new URL("../db/migrations", import.meta.url).href), () => {});
  }

  const owner = new pg.Client({ connectionString: url });
  await owner.connect();
  try {
    // The connector's password for this run only (vitest.config.ts made it).
    const password = process.env.TEST_CONNECTOR_PASSWORD ?? "";
    await owner.query(`ALTER ROLE stockroom_connector WITH PASSWORD ${owner.escapeLiteral(password)}`);
    // Lets the planted-bug tests run "as the connector" inside an owner transaction that
    // they roll back (SET LOCAL ROLE). Test database only; the real branches don't get it.
    await owner.query("GRANT stockroom_connector TO CURRENT_USER WITH INHERIT FALSE, SET TRUE");
  } finally {
    await owner.end();
  }
}
