import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 04's Worker. It deploys as learn-mcp-step-04, beside steps 1 to 3, and has
 * its own KV namespace and D1 database, so earlier steps keep working while graded.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-04",
    // Step 4 was created on 2026-12-11, but the pinned Workers runtime supports dates
    // only up to 2026-12-08 and refuses to start with a later one, so this is the
    // newest date it can run. Node.js compatibility is on by default from 2026-08-04.
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    env: {
      // Notes, one key per note, prefixed by company and user.
      // Created with: npx cf kv namespaces create (title learn-mcp-step-04-notes)
      NOTES: bindings.kv({ id: "02596711de804b9a89d97bbe64e4468a" }),
      // Auth data only: users, sessions, companies, members, OAuth clients and keys.
      // Created with: npx cf d1 create (name learn-mcp-step-04-auth)
      AUTH_DB: bindings.d1({ id: "3fe6024e-9fdd-41bc-987a-eba848f53b78" }),
      // The Worker's public URL. Not a secret. Local dev overrides it in .dev.vars.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-04.tahirbaba.workers.dev"),
      // Set with: npx cf workers secrets update BETTER_AUTH_SECRET (you run it, not Claude).
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
