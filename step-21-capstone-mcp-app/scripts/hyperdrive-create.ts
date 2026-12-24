/**
 * npm run hyperdrive:create -- shared       (then: -- dedicated)
 * Creates one of the capstone's two Hyperdrive configs, as stockroom_connector, with
 * query caching OFF. You run it in your own terminal.
 *   shared     learn-mcp-step-21-db             -> neondb (the shared tables)
 *   dedicated  learn-mcp-step-21-enterprise-db  -> stockroom_enterprise (the dedicated company)
 * both in the capstone's own Neon project, on the SECOND Cloudflare account.
 * HYPERDRIVE_TARGET=staging creates the staging configs instead (STAGING_OWNER_DATABASE_URL).
 *
 * Why a script: the config holds the connector's password, and caching can only be
 * turned off through the raw request (--body). Building that JSON in Command Prompt or
 * Windows PowerShell mangles the quotes, and a hyperdrive.json file would put the
 * password on disk. This reads the host from PROD_OWNER_DATABASE_URL and the password from
 * CONNECTOR_PASSWORD in .dev.vars, and hands the request to cf directly (no shell), so the
 * password is never printed, saved or pasted anywhere.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tenantDatabases } from "./target.ts";

const tier = process.argv[2];
if (tier !== "shared" && tier !== "dedicated") {
  console.error("Usage: npm run hyperdrive:create -- <shared|dedicated>");
  process.exit(1);
}

const staging = process.env.HYPERDRIVE_TARGET === "staging";
const ownerUrl = staging ? process.env.STAGING_OWNER_DATABASE_URL : process.env.PROD_OWNER_DATABASE_URL;
const password = process.env.CONNECTOR_PASSWORD;
if (!ownerUrl || !password) {
  console.error(`Set ${staging ? "STAGING" : "PROD"}_OWNER_DATABASE_URL and CONNECTOR_PASSWORD in .dev.vars first (see .dev.vars.example).`);
  process.exit(1);
}
const url = new URL(tenantDatabases(ownerUrl).find((db) => db.name === tier)?.url ?? ownerUrl);
// Hyperdrive does the pooling, so it connects to Neon's direct endpoint, not the "-pooler" one.
const host = url.hostname.replace("-pooler.", ".");
const body = {
  name: `learn-mcp-step-21${staging ? "-staging" : ""}-${tier === "shared" ? "db" : "enterprise-db"}`,
  origin: { scheme: "postgres", host, port: Number(url.port || 5432), database: url.pathname.slice(1), user: "stockroom_connector", password },
  // A cache keyed on the query text can't see which company the transaction is for.
  caching: { disabled: true },
};
console.log("Creating Hyperdrive config:", JSON.stringify({ ...body, origin: { ...body.origin, password: "<hidden>" } }, null, 2));

const cf = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url).href);
const result = spawnSync(process.execPath, [cf, "hyperdrive", "create", "--body", JSON.stringify(body)], { stdio: "inherit" });
process.exit(result.status ?? 1);
