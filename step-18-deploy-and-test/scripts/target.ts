/**
 * Which Neon branch an owner script changes. Every db:* script takes `dev` or `prod` first,
 * so you always say out loud which branch you mean:
 *   dev  -> DEV_OWNER_DATABASE_URL  (the branch npm run dev uses)
 *   prod -> PROD_OWNER_DATABASE_URL (the step-11 branch, behind Hyperdrive and the deployed Worker)
 *   staging -> STAGING_OWNER_DATABASE_URL (step 18: the step-18-staging branch, behind staging's Hyperdrive)
 * Both are the owner role's connection strings, kept only in the git-ignored .dev.vars.
 *
 * Step 7: each branch holds TWO tenant databases, the shared one (the URL's own database,
 * neondb) and the enterprise company's dedicated one (stockroom_enterprise).
 */
export const DEDICATED_DATABASE = "stockroom_enterprise";

export type TenantDatabase = { name: "shared" | "dedicated"; url: string };

/**
 * The tenant databases on a branch, from its owner URL.
 *
 * Step 11: the free plan allows only 10 Hyperdrive configs, so the deployed step 11 Worker
 * reaches its dedicated company through step 10's enterprise Hyperdrive (the step-10
 * branch's stockroom_enterprise; step 11 adds no Neon migration). PROD_ENTERPRISE_OWNER_DATABASE_URL,
 * when set in .dev.vars, points the prod scripts (seed, embed, migrate) at that same database.
 */
export function tenantDatabases(sharedUrl: string): TenantDatabase[] {
  const override = sharedUrl === process.env.PROD_OWNER_DATABASE_URL ? process.env.PROD_ENTERPRISE_OWNER_DATABASE_URL : undefined;
  const dedicated = new URL(override || sharedUrl);
  dedicated.pathname = `/${DEDICATED_DATABASE}`;
  return [
    { name: "shared", url: sharedUrl },
    { name: "dedicated", url: dedicated.toString() },
  ];
}

export function ownerUrl(usage: string): { target: "dev" | "prod" | "staging"; url: string; rest: string[] } {
  const [target, ...rest] = process.argv.slice(2);
  if (target !== "dev" && target !== "prod" && target !== "staging") {
    console.error(`Usage: ${usage}`);
    process.exit(1);
  }
  const name = target === "dev" ? "DEV_OWNER_DATABASE_URL" : target === "staging" ? "STAGING_OWNER_DATABASE_URL" : "PROD_OWNER_DATABASE_URL";
  const url = process.env[name];
  if (!url) {
    // An empty DEV_OWNER_DATABASE_URL= line in .dev.vars lands here too.
    console.error(`${name} is not set. Put the owner's connection string for that branch in .dev.vars (never commit it).`);
    process.exit(1);
  }
  console.log(`${target}: ${new URL(url).host}${new URL(url).pathname}`);
  return { target, url, rest };
}
