/**
 * Which Neon branch an owner script changes. Every db:* script takes `dev` or `prod` first,
 * so you always say out loud which branch you mean:
 *   dev  -> DEV_OWNER_DATABASE_URL  (the step-06-dev branch, used by npm run dev)
 *   prod -> PROD_OWNER_DATABASE_URL (the step-06 branch, behind Hyperdrive and the deployed Worker)
 * Both are the owner role's connection strings, kept only in the git-ignored .dev.vars.
 */
export function ownerUrl(usage: string): { target: "dev" | "prod"; url: string; rest: string[] } {
  const [target, ...rest] = process.argv.slice(2);
  if (target !== "dev" && target !== "prod") {
    console.error(`Usage: ${usage}`);
    process.exit(1);
  }
  const name = target === "dev" ? "DEV_OWNER_DATABASE_URL" : "PROD_OWNER_DATABASE_URL";
  const url = process.env[name];
  if (!url) {
    console.error(`${name} is not set. Put the owner's connection string for that branch in .dev.vars (never commit it).`);
    process.exit(1);
  }
  console.log(`${target}: ${new URL(url).host}${new URL(url).pathname}`);
  return { target, url, rest };
}
