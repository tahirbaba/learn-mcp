/**
 * npm run stripe:setup -- <dev|prod|staging>
 *
 * Step 20: creates (or finds) the Stripe TEST-mode products and monthly prices for Pro and
 * Business, then stores each price ID in the plans table of the branch you name (the
 * shared database, where billing lives). Safe to run again: prices are found by their
 * lookup_key, never created twice.
 *
 * Reads STRIPE_SECRET_KEY (sk_test_...) and the branch's owner URL from the git-ignored
 * .dev.vars. Refuses a live key. Prints only product and price IDs, never a key.
 */
import pg from "pg";
import { ownerUrl } from "./target.ts";

const { url } = ownerUrl("npm run stripe:setup -- <dev|prod|staging>");
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  console.error("Set STRIPE_SECRET_KEY to a Stripe TEST key (sk_test_...) in .dev.vars. Live keys are refused.");
  process.exit(1);
}

const PLANS = [
  { plan_id: "pro", name: "Stockroom Sales Pro", cents: 1900 },
  { plan_id: "business", name: "Stockroom Sales Business", cents: 9900 },
];

async function stripe(path: string, body?: Record<string, string>) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: body ? new URLSearchParams(body) : undefined,
  });
  const json = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Stripe ${path}: HTTP ${response.status} ${(json.error as { message?: string })?.message ?? ""}`);
  return json;
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  for (const plan of PLANS) {
    const lookup = `stockroom_${plan.plan_id}_monthly`;
    const found = (await stripe(`prices?lookup_keys[]=${lookup}&active=true`)).data as { id: string }[];
    let priceId = found[0]?.id;
    if (!priceId) {
      const product = await stripe("products", { name: plan.name });
      const price = await stripe("prices", {
        product: String(product.id),
        currency: "usd",
        unit_amount: String(plan.cents),
        "recurring[interval]": "month",
        lookup_key: lookup,
      });
      priceId = String(price.id);
      console.log(`created ${plan.plan_id}: product ${product.id}, price ${priceId}`);
    } else {
      console.log(`found   ${plan.plan_id}: price ${priceId}`);
    }
    await client.query("UPDATE plans SET stripe_price_id = $2 WHERE plan_id = $1", [plan.plan_id, priceId]);
  }
  console.log("Saved the price IDs in the plans table.");
} finally {
  await client.end();
}
