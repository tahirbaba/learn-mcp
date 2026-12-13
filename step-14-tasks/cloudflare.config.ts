import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Step 14's Worker. It deploys as learn-mcp-step-14 with its own D1 sign-in database, KV
 * namespace, queues, Workflow and Hyperdrive configs, so earlier steps keep working while
 * they are graded.
 *
 * A SECOND Cloudflare account (docs/costs-and-cleanup.md, "The D1 database limit", option
 * 2): steps 4 to 13 used the free plan's 10 D1 databases and 10 Hyperdrive configs on the
 * first account, so steps 14 onward deploy to a second free account. This folder is bound
 * to it with `npx cf auth activate second-account`, so every cf command run here uses it.
 *
 * Neon: no new branch. The two Hyperdrive configs on the second account point at the same
 * databases steps 12 and 13 use (the step-11 branch's neondb, the step-10 branch's
 * stockroom_enterprise). Migration 0013 only ADDS columns and widens a check, so steps 10
 * to 13 are unaffected.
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
 * New in step 13: the sales-report Workflow (durable steps, then a wait for approval).
 * New in step 14: nothing to bind. The same Workflow now also runs as MCP tasks.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-14",
    // The day this step was created, in UTC.
    compatibilityDate: "2026-12-13",
    entrypoint,
    observability: { enabled: true },
    // Step 11: UserState is a Durable Object class exported by src/index.ts, with SQLite
    // storage. Declaring it here creates its namespace on the first deploy.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 13: SalesReportWorkflow is a WorkflowEntrypoint class exported by src/index.ts.
      // Declaring it here creates the Workflow on the first deploy.
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-14-sales-report" }),
    },
    // Step 12: this Worker's queue() handler consumes both queues. A message that fails 3
    // times (30 seconds apart) goes to the dead-letter queue, whose handler marks its rows
    // failed so the import can still finish.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-14-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
      }),
      triggers.queue({ name: "learn-mcp-step-14-order-imports-dlq", maxBatchSize: 10, maxRetries: 3 }),
    ],
    env: {
      // Auth data only. Created with: npx cf d1 create --name learn-mcp-step-14-auth
      AUTH_DB: bindings.d1({ id: "REPLACE-WITH-STEP-14-D1-ID" }),
      // The shared database (the step-11 branch's neondb), query caching off.
      // Created with: npm run hyperdrive:create -- shared
      HYPERDRIVE: bindings.hyperdrive({ id: "REPLACE-WITH-STEP-14-SHARED-HYPERDRIVE-ID" }),
      // The enterprise company's own database (the step-10 branch's stockroom_enterprise, which
      // steps 11 to 13 use too). Each deployment's companies have their own org IDs, kept
      // apart by row-level security. Created with: npm run hyperdrive:create -- dedicated
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "REPLACE-WITH-STEP-14-DEDICATED-HYPERDRIVE-ID" }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Created with: npx cf kv namespaces create --title learn-mcp-step-14-settings
      SETTINGS_CACHE: bindings.kv({ id: "REPLACE-WITH-STEP-14-KV-ID" }),
      // Workers AI, for @cf/baai/bge-m3 embeddings (1,024 numbers per text). No ID: the
      // binding belongs to the account. Always remote, even in npm run dev.
      AI: bindings.ai(),
      // Which embedder the server uses: "bge-m3" (the real model). The tests set "test",
      // a deterministic embedder that needs no network (src/search/embed.ts).
      EMBEDDER: bindings.text("bge-m3"),
      // The Worker's public URL. Not a secret.
      // The second account's workers.dev subdomain.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-14.REPLACE-WITH-SUBDOMAIN.workers.dev"),
      // Step 11: this Worker's own UserState objects. Each is named org:<orgId>:user:<userId>
      // (tenantObjectName), never from tool input.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-14", exportName: "UserState" }),
      // Step 12: the producer side of the order-imports queue (bulk_import_orders sends here).
      // The step number in the name keeps later steps, which copy this config, from
      // consuming this step's messages.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-14-order-imports" }),
      // Step 13: starts and finds runs of the sales-report Workflow (start_sales_report,
      // get_report_status, approve_report). Step 14: also generate_sales_report and the
      // tasks/* methods, which find each task's run by its ID and can terminate it.
      SALES_REPORT: bindings.workflow({
        name: "learn-mcp-step-14-sales-report",
        worker: "learn-mcp-step-14",
        exportName: "SalesReportWorkflow",
      }),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
    },
  },
});
