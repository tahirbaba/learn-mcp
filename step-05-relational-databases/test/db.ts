import { env } from "cloudflare:workers";
import { Client } from "pg";

/** Copies the demo company's sales into a test company, the way `npm run db:seed` does. */
export async function seedCompany(orgId: string): Promise<number> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  // Same reason as in src/db/client.ts: a late socket error must not go unhandled.
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows } = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
    return rows[0]?.copied ?? 0;
  } finally {
    await client.end();
  }
}

/** Runs one query against the test database, for checks the tools don't expose. */
export async function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  // Same reason as in src/db/client.ts: a late socket error must not go unhandled.
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}
