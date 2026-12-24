/**
 * npm run db:seed -- <dev|prod|staging> <company id> [shared|dedicated]
 * Copies the demo company's sales into your company, so your signed-in account has data.
 * Find your company ID with the D1 query in NOTES.md. Running it twice does nothing.
 * Give `dedicated` for the enterprise company: its data lives in its own database
 * (and its row in the D1 tenant table must say so, see NOTES.md). Default: shared.
 *
 * Row-level security applies to the owner too (FORCE), so copy_demo_company sets the
 * company itself, inside this one transaction.
 */
import pg from "pg";
import { ownerUrl, tenantDatabases } from "./target.ts";

const usage = "npm run db:seed -- <dev|prod|staging> <company id> [shared|dedicated]";
const { url: sharedUrl, rest } = ownerUrl(usage);
const [orgId, tier = "shared"] = rest;
if (!orgId || (tier !== "shared" && tier !== "dedicated")) {
  console.error(`Usage: ${usage}`);
  process.exit(1);
}
const target = tenantDatabases(sharedUrl).find((db) => db.name === tier);
if (!target) throw new Error(`No ${tier} database`);
console.log(`seeding the ${tier} database`);
const client = new pg.Client({ connectionString: target.url });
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
