/**
 * npm run db:seed -- <dev|prod> <company id>
 * Copies the demo company's sales into your company, so your signed-in account has data.
 * Find your company ID with the D1 query in NOTES.md. Running it twice does nothing.
 *
 * Row-level security applies to the owner too (FORCE), so copy_demo_company sets the
 * company itself, inside this one transaction.
 */
import pg from "pg";
import { ownerUrl } from "./target.ts";

const { url, rest } = ownerUrl("npm run db:seed -- <dev|prod> <company id>");
const orgId = rest[0];
if (!orgId) {
  console.error("Usage: npm run db:seed -- <dev|prod> <company id>");
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  const { rows } = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
  await client.query("COMMIT");
  const copied = rows[0]?.copied ?? 0;
  console.log(copied > 0 ? `copied ${copied} demo orders into ${orgId}` : `${orgId} already has sales: nothing copied`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
