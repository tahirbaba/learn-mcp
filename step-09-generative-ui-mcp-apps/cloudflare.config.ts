import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 09's Worker. It deploys as learn-mcp-step-09, beside steps 1 to 8, with its own
 * D1 sign-in database, its own Neon branch (step-09), its own Hyperdrive configs and its
 * own KV namespace, so earlier steps keep working while they are graded.
 *
 * Two tenant databases on the step-09 branch (copied with the branch from step-08):
 *   - neondb               the SHARED database: most companies, kept apart by row-level security
 *   - stockroom_enterprise a DEDICATED database for an enterprise company (the same migrations)
 * The Worker holds no connection string: it reaches each only through its Hyperdrive
 * binding, as stockroom_connector. The tenant router (src/tenant/db.ts) picks between them.
 *
 * New in step 8: the AI binding, for bge-m3 embeddings (search by meaning).
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-09",
    // The pinned Workers runtime supports dates only up to 2026-12-08 and refuses to
    // start with a later one, so this is the newest date it can run (see step 6).
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    env: {
      // Auth data only. Created with: npx cf d1 create --name learn-mcp-step-09-auth
      AUTH_DB: bindings.d1({ id: "00000000-0000-0000-0000-000000000000" }),
      // The shared database, query caching off. Created with: npm run hyperdrive:create -- shared
      HYPERDRIVE: bindings.hyperdrive({ id: "00000000000000000000000000000000" }),
      // The enterprise company's own database. Created with: npm run hyperdrive:create -- dedicated
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "00000000000000000000000000000000" }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Created with: npx cf kv namespaces create --title learn-mcp-step-09-settings
      SETTINGS_CACHE: bindings.kv({ id: "00000000000000000000000000000000" }),
      // Workers AI, for @cf/baai/bge-m3 embeddings (1,024 numbers per text). No ID: the
      // binding belongs to the account. Always remote, even in npm run dev.
      AI: bindings.ai(),
      // Which embedder the server uses: "bge-m3" (the real model). The tests set "test",
      // a deterministic embedder that needs no network (src/search/embed.ts).
      EMBEDDER: bindings.text("bge-m3"),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.tahirbaba.workers.dev"),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
