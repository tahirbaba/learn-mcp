import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 12's Worker. It deploys as learn-mcp-step-12, beside the earlier steps, with its
 * own D1 sign-in database, KV namespace and queues, so earlier steps keep working while
 * they are graded.
 *
 * Neon: the free plan's 10 Hyperdrive configs are all used (steps 6 to 11), so this step
 * reuses step 11's shared Hyperdrive (the step-11 branch) and step 10's dedicated one. Its
 * migration (0011, the imports tables) only ADDS tables, so steps 10 and 11 are unaffected.
 *
 * Two tenant databases:
 *   - neondb               the SHARED database: most companies, kept apart by row-level security
 *   - stockroom_enterprise a DEDICATED database for an enterprise company (the same migrations)
 * The Worker holds no connection string: it reaches each only through its Hyperdrive
 * binding, as stockroom_connector. The tenant router (src/tenant/db.ts) picks between them.
 *
 * New in step 8: the AI binding, for bge-m3 embeddings (search by meaning).
 * New in step 11: the UserState Durable Object (SQLite storage), one per user per company.
 * New in step 12: the order-imports queue (producer and consumer) and its dead-letter queue.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-12",
    // The day this step was created, in UTC.
    compatibilityDate: "2026-12-13",
    entrypoint,
    observability: { enabled: true },
    // Step 11: UserState is a Durable Object class exported by src/index.ts, with SQLite
    // storage. Declaring it here creates its namespace on the first deploy.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    // Step 12: this Worker's queue() handler consumes both queues. A message that fails 3
    // times (30 seconds apart) goes to the dead-letter queue, whose handler marks its rows
    // failed so the import can still finish.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-12-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
      }),
      triggers.queue({ name: "learn-mcp-step-12-order-imports-dlq", maxBatchSize: 10, maxRetries: 3 }),
    ],
    env: {
      // Auth data only. Created with: npx cf d1 create --name learn-mcp-step-12-auth
      AUTH_DB: bindings.d1({ id: "1f46ed4b-ee60-4bf2-9207-e5e92a9fcc70" }),
      // The shared database, query caching off. Created with: npm run hyperdrive:create -- shared
      // STEP 11's shared config (see the note at the top): this step adds no Hyperdrive.
      HYPERDRIVE: bindings.hyperdrive({ id: "dcf700df2c6740219e6fbeaa3c720606" }),
      // The enterprise company's own database. The free plan allows 10 Hyperdrive configs and
      // steps 6 to 11 used them all, so this reuses STEP 10's dedicated config (the step-10
      // branch's stockroom_enterprise, same schema: step 11 adds no Neon migration). Each
      // deployment's companies have their own org IDs, kept apart by row-level security.
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "e36af64748fb4f02b7a858474d872688" }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Created with: npx cf kv namespaces create --title learn-mcp-step-12-settings
      SETTINGS_CACHE: bindings.kv({ id: "9b98d293df614282aa392610ed92f898" }),
      // Workers AI, for @cf/baai/bge-m3 embeddings (1,024 numbers per text). No ID: the
      // binding belongs to the account. Always remote, even in npm run dev.
      AI: bindings.ai(),
      // Which embedder the server uses: "bge-m3" (the real model). The tests set "test",
      // a deterministic embedder that needs no network (src/search/embed.ts).
      EMBEDDER: bindings.text("bge-m3"),
      // The Worker's public URL. Not a secret.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-12.tahirbaba.workers.dev"),
      // Step 11: this Worker's own UserState objects. Each is named org:<orgId>:user:<userId>
      // (tenantObjectName), never from tool input.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-12", exportName: "UserState" }),
      // Step 12: the producer side of the order-imports queue (bulk_import_orders sends here).
      // The step number in the name keeps later steps, which copy this config, from
      // consuming this step's messages.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-12-order-imports" }),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
