import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 11's Worker. It deploys as learn-mcp-step-11, beside steps 1 to 9, with its own
 * D1 sign-in database, its own Neon branch (step-11), its own Hyperdrive configs and its
 * own KV namespace, so earlier steps keep working while they are graded.
 *
 * Two tenant databases on the step-11 branch (copied with the branch from step-09):
 *   - neondb               the SHARED database: most companies, kept apart by row-level security
 *   - stockroom_enterprise a DEDICATED database for an enterprise company (the same migrations)
 * The Worker holds no connection string: it reaches each only through its Hyperdrive
 * binding, as stockroom_connector. The tenant router (src/tenant/db.ts) picks between them.
 *
 * New in step 8: the AI binding, for bge-m3 embeddings (search by meaning).
 * New in step 11: the UserState Durable Object (SQLite storage), one per user per company.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-11",
    // The pinned Workers runtime supports dates only up to 2026-12-08 and refuses to
    // start with a later one, so this is the newest date it can run (see step 6).
    compatibilityDate: "2026-12-08",
    entrypoint,
    observability: { enabled: true },
    // Step 11: UserState is a Durable Object class exported by src/index.ts, with SQLite
    // storage. Declaring it here creates its namespace on the first deploy.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      // Auth data only. Created with: npx cf d1 create --name learn-mcp-step-11-auth
      AUTH_DB: bindings.d1({ id: "d5e35f00-ee37-4127-aaed-afb8f5029401" }),
      // The shared database, query caching off. Created with: npm run hyperdrive:create -- shared
      HYPERDRIVE: bindings.hyperdrive({ id: "dcf700df2c6740219e6fbeaa3c720606" }),
      // The enterprise company's own database. The free plan allows 10 Hyperdrive configs and
      // steps 6 to 11 used them all, so this reuses STEP 10's dedicated config (the step-10
      // branch's stockroom_enterprise, same schema: step 11 adds no Neon migration). Each
      // deployment's companies have their own org IDs, kept apart by row-level security.
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "e36af64748fb4f02b7a858474d872688" }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Created with: npx cf kv namespaces create --title learn-mcp-step-11-settings
      SETTINGS_CACHE: bindings.kv({ id: "558c05427dea4010a409dd0d6c078b48" }),
      // Workers AI, for @cf/baai/bge-m3 embeddings (1,024 numbers per text). No ID: the
      // binding belongs to the account. Always remote, even in npm run dev.
      AI: bindings.ai(),
      // Which embedder the server uses: "bge-m3" (the real model). The tests set "test",
      // a deterministic embedder that needs no network (src/search/embed.ts).
      EMBEDDER: bindings.text("bge-m3"),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.tahirbaba.workers.dev"),
      // Step 11: this Worker's own UserState objects. Each is named org:<orgId>:user:<userId>
      // (tenantObjectName), never from tool input.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" }),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
