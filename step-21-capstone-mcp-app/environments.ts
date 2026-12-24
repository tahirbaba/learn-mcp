/**
 * The capstone's resources, per environment. None of these IDs is a secret (a binding ID is
 * useless without the account's API token), so they are committed; secrets go in with
 * `cf workers secrets update` and never in this file.
 *
 *   production  learn-mcp-step-21          Stockroom Inventory, with its OWN D1, KV and Neon
 *                                          project (nothing shared with steps 1 to 20)
 *   staging     learn-mcp-step-21-staging  its own D1, KV and Neon branch
 *
 * The IDs start empty: you create the resources (NOTES.md, "Set up the capstone's
 * resources") and paste each ID here. Until then a deploy stops with a message naming what
 * is missing. Tests and `cf dev` run locally (Miniflare) and use local stand-ins.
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
    worker: "learn-mcp-step-21",
    url: `https://learn-mcp-step-21.${SUBDOMAIN}`,
    authDb: "", // npx cf d1 create --name learn-mcp-step-21-auth
    settingsKv: "", // npx cf kv namespaces create --title learn-mcp-step-21-settings
    hyperdrive: "", // npm run hyperdrive:create -- shared   (you run it)
    hyperdriveEnterprise: "", // npm run hyperdrive:create -- dedicated   (you run it)
    // A custom domain needs a zone on this Cloudflare account, e.g. ["inventory.example.com"].
    domains: [],
  },
  staging: {
    worker: "learn-mcp-step-21-staging",
    url: `https://learn-mcp-step-21-staging.${SUBDOMAIN}`,
    authDb: "", // npx cf d1 create --name learn-mcp-step-21-staging-auth
    settingsKv: "", // npx cf kv namespaces create --title learn-mcp-step-21-staging-settings
    hyperdrive: "", // HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- shared
    hyperdriveEnterprise: "", // HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- dedicated
    domains: [],
  },
};

/** Local stand-ins for the tests and cf dev, which never reach the deployed resources. */
const LOCAL = { authDb: "00000000-0000-4000-8000-000000000021", settingsKv: "00000000000040008000000000000021", hyperdrive: "00000000000040008000000000000a21", hyperdriveEnterprise: "00000000000040008000000000000b21" };

/**
 * The environment for a cf --mode. No mode (plain cf deploy) means production. The test
 * runner's "test" mode and cf dev's "development" mode read production's binding names
 * but run locally (Miniflare), so they never touch the deployed resources.
 */
export function environmentFor(mode: string | undefined): Environment {
  const local = mode === "test" || mode === "development";
  const name = mode === undefined || local ? "production" : mode;
  if (name !== "production" && name !== "staging") throw new Error(`Unknown mode "${name}": use production or staging.`);
  const base = ENVIRONMENTS[name];
  const env: Environment = local ? { ...base, ...Object.fromEntries(Object.entries(LOCAL).map(([k, v]) => [k, base[k as keyof typeof LOCAL] || v])) } : base;
  const missing = (["authDb", "settingsKv", "hyperdrive", "hyperdriveEnterprise"] as const).filter((key) => !env[key]);
  if (missing.length) throw new Error(`The ${name} environment is missing ${missing.join(", ")} in environments.ts. See NOTES.md, "Set up the capstone's resources".`);
  return env;
}
