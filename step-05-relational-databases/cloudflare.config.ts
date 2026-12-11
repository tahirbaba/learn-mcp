import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 05's Worker. It deploys as learn-mcp-step-05, beside steps 1 to 4, with its own
 * D1 sign-in database and its own Neon branch (step-05), so earlier steps keep working
 * while they are graded. The KV notes from steps 2 to 4 are gone: sales data is in Neon.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-05",
    // Step 5 was created on 2026-12-11, but the pinned Workers runtime supports dates
    // only up to 2026-12-08 and refuses to start with a later one, so this is the
    // newest date it can run. Node.js compatibility (which pg needs) is on by default
    // from 2026-08-04.
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    env: {
      // Auth data only: users, sessions, companies, members, OAuth clients and keys.
      // Created with: npx cf d1 create --name learn-mcp-step-05-auth
      AUTH_DB: bindings.d1({ id: "c4479ee8-3c91-4ff1-8a96-16e2f92c2db7" }),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-05.tahirbaba.workers.dev"),
      // Secrets: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
      // The Neon connection string for the step-05 branch. Step 6 replaces it with Hyperdrive.
      DATABASE_URL: bindings.secret(),
    },
  },
});
