/**
 * Step 18: the resources of each environment. None of these IDs is a secret (a binding ID
 * is useless without the account's API token), so they are committed; secrets go in with
 * `cf workers secrets update --mode <mode>` and never in this file.
 *
 *   production  learn-mcp-step-18          the server the clients use (steps 14 to 17's
 *                                          D1, KV and Neon branches on the second account)
 *   staging     learn-mcp-step-18-staging  its own D1, KV and Neon branch, so a test or a
 *                                          bad migration on staging never touches a real
 *                                          company's data or settings
 *
 * Fill in the staging IDs once you have created the staging resources (NOTES.md, "Set up
 * staging"). Until then `npm run deploy:staging` stops with a message naming what's missing.
 */
export type Environment = {
  /** The Worker's name, and the prefix of its queue and Workflow names. */
  worker: string;
  /** Its public origin (BETTER_AUTH_URL). */
  url: string;
  /** D1 sign-in database ID. */
  authDb: string;
  /** Settings KV namespace ID. */
  settingsKv: string;
  /** Hyperdrive config IDs: the shared tables, and the enterprise company's database. */
  hyperdrive: string;
  hyperdriveEnterprise: string;
  /** Custom domains (cf deploy attaches them). Empty: workers.dev only. */
  domains: string[];
};

const SUBDOMAIN = "muhammadtahirhasnidev.workers.dev";

export const ENVIRONMENTS: Record<"production" | "staging", Environment> = {
  production: {
    worker: "learn-mcp-step-18",
    url: `https://learn-mcp-step-18.${SUBDOMAIN}`,
    authDb: "8a655943-7481-472a-9b16-7ee702846d43",
    settingsKv: "ce080a488a4c4565a20967b8d69b241e",
    hyperdrive: "1cf533464b2843ab8c9570306a7c0601",
    hyperdriveEnterprise: "e834169a500441b99a0bc365d1d1297d",
    // A custom domain needs a zone on this Cloudflare account, e.g. ["mcp.example.com"].
    domains: [],
  },
  staging: {
    worker: "learn-mcp-step-18-staging",
    url: `https://learn-mcp-step-18-staging.${SUBDOMAIN}`,
    authDb: "", // npx cf d1 create --name learn-mcp-step-18-staging-auth
    settingsKv: "", // npx cf kv namespaces create --title learn-mcp-step-18-staging-settings
    hyperdrive: "", // HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- shared
    hyperdriveEnterprise: "", // HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- dedicated
    domains: [],
  },
};

/**
 * The environment for a cf --mode. No mode (plain cf deploy) means production. The test
 * runner's "test" mode and cf dev's "development" mode read production's binding names
 * but run locally (Miniflare), so they never touch the deployed resources.
 */
export function environmentFor(mode: string | undefined): Environment {
  const name = mode === undefined || mode === "test" || mode === "development" ? "production" : mode;
  if (name !== "production" && name !== "staging") throw new Error(`Unknown mode "${name}": use production or staging.`);
  const env = ENVIRONMENTS[name];
  const missing = (["authDb", "settingsKv", "hyperdrive", "hyperdriveEnterprise"] as const).filter((key) => !env[key]);
  if (missing.length) throw new Error(`The ${name} environment is missing ${missing.join(", ")} in environments.ts. See NOTES.md, "Set up staging".`);
  return env;
}
