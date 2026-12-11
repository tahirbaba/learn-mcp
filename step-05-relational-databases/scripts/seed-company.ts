/**
 * npm run db:seed -- <company id>
 * Copies the demo company's sales into your company, so your signed-in account has data.
 * Find your company ID with the D1 query in NOTES.md. Running it twice does nothing.
 */
import pg from "pg";

const url = process.env.DATABASE_URL;
const orgId = process.argv[2];
if (!url || !orgId) {
  console.error("Usage: npm run db:seed -- <company id>   (with DATABASE_URL in .dev.vars)");
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows } = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
  const copied = rows[0]?.copied ?? 0;
  console.log(copied > 0 ? `copied ${copied} demo orders into ${orgId}` : `${orgId} already has sales: nothing copied`);
} finally {
  await client.end();
}
