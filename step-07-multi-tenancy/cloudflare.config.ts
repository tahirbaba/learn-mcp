import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 07's Worker. It deploys as learn-mcp-step-07, beside steps 1 to 6, with its own
 * D1 sign-in database, its own Neon branch (step-07), its own Hyperdrive configs and its
 * own KV namespace, so earlier steps keep working while they are graded.
 *
 * Two tenant databases on the step-07 branch:
 *   - neondb               the SHARED database: most companies, kept apart by row-level security
 *   - stockroom_enterprise a DEDICATED database for an enterprise company (the same migrations)
 * The Worker holds no connection string: it reaches each only through its Hyperdrive
 * binding, as the least-privilege role stockroom_connector. The tenant router
 * (src/tenant/db.ts) is the only code that picks between them.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-07",
    // The pinned Workers runtime supports dates only up to 2026-12-08 and refuses to
    // start with a later one, so this is the newest date it can run (see step 6).
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    env: {
      // Auth data only: users, sessions, companies, members, invitations, OAuth clients,
      // keys, and the tenant table (which tier each company is on).
      // Created with: npx cf d1 create --name learn-mcp-step-07-auth
      AUTH_DB: bindings.d1({ id: "a20907fa-25fd-400a-b39c-afecbb43249a" }),
      // The shared database, with query caching off (a cache keyed on query text can't
      // see which company a transaction is for). Created with: npm run hyperdrive:create -- shared
      // Locally (npm run dev), the .env line CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
      HYPERDRIVE: bindings.hyperdrive({ id: "822144b792ae49c1801e28bac5df06c6" }),
      // The enterprise company's own database. Created with: npm run hyperdrive:create -- dedicated
      // Locally, the .env line CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE.
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "182a137d7b22457aa38a3804f5a2b11b" }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Created with: npx cf kv namespaces create --title learn-mcp-step-07-settings
      SETTINGS_CACHE: bindings.kv({ id: "5388a541932d4dfdb47fe23961d53ed3" }),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-07.tahirbaba.workers.dev"),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
