/**
 * npm run db:seed -- <dev|prod|staging> <company id> <a|b> [shared|dedicated]
 * Gives a company the sample stockroom (products, suppliers, opening stock and a month of
 * sales), so your signed-in account has something to work with:
 *   a  a Karachi grocery wholesaler     b  a Lahore household and electronics shop
 * Find your company ID with the D1 query in NOTES.md. Running it twice does nothing.
 * Give `dedicated` for the enterprise company (its data lives in its own database).
 *
 * Row-level security applies to the owner too (FORCE), so seed_inventory sets the
 * company itself, inside this one transaction.
 */
import pg from "pg";
import { ownerUrl, tenantDatabases } from "./target.ts";

const usage = "npm run db:seed -- <dev|prod|staging> <company id> <a|b> [shared|dedicated]";
const { url: sharedUrl, rest } = ownerUrl(usage);
const [orgId, variant, tier = "shared"] = rest;
if (!orgId || (variant !== "a" && variant !== "b") || (tier !== "shared" && tier !== "dedicated")) {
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
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const has = await client.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (has.rowCount) {
    console.log(`${orgId} already has products: nothing seeded`);
  } else {
    const { rows } = await client.query<{ made: number }>("SELECT seed_inventory($1, $2) AS made", [orgId, variant]);
    console.log(`seeded ${rows[0]?.made ?? 0} products into ${orgId}`);
  }
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
