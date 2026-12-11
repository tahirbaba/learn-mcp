import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 06's Worker. It deploys as learn-mcp-step-06, beside steps 1 to 5, with its own
 * D1 sign-in database, its own Neon branch (step-06) and its own Hyperdrive config, so
 * earlier steps keep working while they are graded.
 *
 * The Worker holds no database connection string: it reaches Neon only through the
 * HYPERDRIVE binding, as the least-privilege role stockroom_connector. The owner's
 * connection strings are used only by the migration scripts, from the git-ignored .dev.vars.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-06",
    // Step 6 was created on 2026-12-12, but the pinned Workers runtime supports dates
    // only up to 2026-12-08 and refuses to start with a later one, so this is the
    // newest date it can run. Node.js compatibility (which pg needs) is on by default
    // from 2026-08-04.
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    env: {
      // Auth data only: users, sessions, companies, members, OAuth clients and keys.
      // Created with: npx cf d1 create --name learn-mcp-step-06-auth
      AUTH_DB: bindings.d1({ id: "00000000-0000-0000-0000-000000000000" }),
      // Pooled connections to the step-06 Neon branch, as stockroom_connector, with query
      // caching off (a cache keyed on query text can't see which company a transaction is for).
      // Created with: npx cf hyperdrive create --body ... (see NOTES.md, "Deploying").
      // Locally, cf dev connects to your dev branch instead: put that connection string in
      // a git-ignored .env file as CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
      HYPERDRIVE: bindings.hyperdrive({ id: "00000000000000000000000000000000" }),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.tahirbaba.workers.dev"),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
