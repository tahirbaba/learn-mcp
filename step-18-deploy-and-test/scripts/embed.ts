/**
 * npm run embed -- <dev|prod|staging> <company id> <company-a|company-b> [shared|dedicated]
 *
 * Loads one company's sales policies (policies/<set>/*.md) as passages, one per numbered
 * rule, and embeds its product descriptions, with bge-m3 through `cf ai run` (your cf
 * login; no API token). Writes as the owner, inside one transaction with the company set,
 * so row-level security checks every row. Running it again replaces the documents.
 */
import pg from "pg";
import { passageText, toVector } from "../src/search/policy.ts";
import { SEARCH_SQL } from "../src/search/queries.ts";
import { replaceDocument } from "../src/search/store.ts";
import { cfEmbed } from "./cf-embed.ts";
import { loadPolicies, POLICY_SETS, type PolicySet } from "./policies.ts";
import { ownerUrl, tenantDatabases } from "./target.ts";

const usage = "npm run embed -- <dev|prod|staging> <company id> <company-a|company-b> [shared|dedicated]";
const { url: sharedUrl, rest } = ownerUrl(usage);
const [orgId, set, tier = "shared"] = rest;
if (!orgId || !POLICY_SETS.includes(set as PolicySet) || (tier !== "shared" && tier !== "dedicated")) {
  console.error(`Usage: ${usage}`);
  process.exit(1);
}
const target = tenantDatabases(sharedUrl).find((db) => db.name === tier)!;
const documents = loadPolicies(set as PolicySet);

console.log(`embedding ${documents.reduce((n, d) => n + d.passages.length, 0)} rules from policies/${set}`);
const passageVectors = cfEmbed(documents.flatMap((d) => d.passages.map((p) => passageText(d.title, p.content))));

const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  let offset = 0;
  for (const doc of documents) {
    const vectors = passageVectors.slice(offset, offset + doc.passages.length);
    offset += doc.passages.length;
    await replaceDocument(client, { orgId, documentId: doc.documentId, title: doc.title, updatedBy: "npm run embed" }, doc.passages, vectors);
    console.log(`  ${doc.title}: ${doc.passages.length} rules`);
  }

  const products = (await client.query<{ product_id: string; name: string; description: string }>(SEARCH_SQL.PRODUCTS_TO_EMBED, [orgId])).rows;
  if (products.length === 0) {
    console.log("  no products with descriptions: seed the company first (npm run db:seed)");
  } else {
    console.log(`embedding ${products.length} product descriptions`);
    const vectors = cfEmbed(products.map((p) => `${p.name}: ${p.description}`));
    for (const [i, p] of products.entries()) {
      await client.query(SEARCH_SQL.SET_PRODUCT_EMBEDDING, [orgId, p.product_id, toVector(vectors[i]!)]);
    }
  }
  await client.query("COMMIT");
  console.log(`done: ${tier} database, company ${orgId}`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
