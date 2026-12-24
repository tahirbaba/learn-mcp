import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { environmentFor } from "./environments.ts";

/**
 * Step 19's Worker, in two environments chosen with `cf deploy --mode <mode>`:
 * production (learn-mcp-step-20, no mode) and staging (learn-mcp-step-20-staging). Each
 * has its own Worker, D1, KV, Neon branch, queues and Workflow, from environments.ts, so
 * nothing (no data, settings or messages) is shared between them. It deploys beside steps
 * 4 to 19, so they keep working while they are graded.
 *
 * A SECOND Cloudflare account (docs/costs-and-cleanup.md, "The D1 database limit", option
 * 2): steps 4 to 13 used the free plan's 10 D1 databases and 10 Hyperdrive configs on the
 * first account, so steps 14 onward deploy to a second free account. This folder is bound
 * to it with `npx cf auth activate second-account`, so every cf command run here uses it.
 *
 * Shared with step 14 (a time-boxed choice, explained in NOTES.md): the D1 sign-in
 * database, the settings KV namespace and both Hyperdrive configs. So this Worker MUST use
 * step 14's BETTER_AUTH_SECRET (Better Auth's signing keys in D1 are encrypted with it).
 * Its own: the Worker, its URL, the three queues and the Workflow, so nothing it consumes
 * is shared. Migration 0014 only ADDS tables and a column, so steps 10 to 14 are unaffected.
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
 * New in step 15: the events queue (producer and consumer), which publishes business events
 * from the outbox table to webhook subscribers. Migration 0014 only ADDS tables and a
 * column, so steps 10 to 14 on the same databases are unaffected.
 */
export default defineConfig(({ mode }) => {
  const e = environmentFor(mode);
  return {
  worker: {
    name: e.worker,
    domains: e.domains,
    // The day this step was created, in UTC.
    // The day this step was created was 2026-12-24 (UTC), but the pinned workerd (tests and
    // cf dev) supports dates up to 2026-12-22, so this is the newest date it can run.
    compatibilityDate: "2026-12-22",
    entrypoint,
    // Step 17: Workers Logs (every console.log line, kept and searchable) and traces
    // (automatic spans for fetch, queue, Durable Object and Workflow calls), all sampled.
    observability: { enabled: true, headSamplingRate: 1, logs: { enabled: true, invocationLogs: true }, traces: { enabled: true, headSamplingRate: 1 } },
    // Step 11: UserState is a Durable Object class exported by src/index.ts, with SQLite
    // storage. Declaring it here creates its namespace on the first deploy.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 20: CompanyUsage counts each company's monthly units (one object per company).
      CompanyUsage: exports.durableObject({ storage: "sqlite" }),
      // Step 13: SalesReportWorkflow is a WorkflowEntrypoint class exported by src/index.ts.
      // Declaring it here creates the Workflow on the first deploy.
      SalesReportWorkflow: exports.workflow({ name: `${e.worker}-sales-report` }),
    },
    // Step 12: this Worker's queue() handler consumes both queues. A message that fails 3
    // times (30 seconds apart) goes to the dead-letter queue, whose handler marks its rows
    // failed so the import can still finish.
    triggers: [
      triggers.queue({
        name: `${e.worker}-order-imports`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: `${e.worker}-order-imports-dlq`,
      }),
      triggers.queue({ name: `${e.worker}-order-imports-dlq`, maxBatchSize: 10, maxRetries: 3 }),
      // Step 15: publish and deliver messages. A failed webhook delivery retries with
      // backoff (the consumer sets the delay), up to 5 times; the subscription keeps the
      // last error. Poll clients never depend on this queue.
      triggers.queue({ name: `${e.worker}-events`, maxBatchSize: 10, maxBatchTimeout: 2, maxRetries: 5 }),
    ],
    env: {
      // Auth data only. Per environment (environments.ts): production shares step 14's, staging has its own
      AUTH_DB: bindings.d1({ id: e.authDb }),
      // The shared database (the step-11 branch's neondb), query caching off.
      // Created with: npm run hyperdrive:create -- shared
      HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdrive }),
      // The enterprise company's own database (the step-10 branch's stockroom_enterprise, which
      // steps 11 to 13 use too). Each deployment's companies have their own org IDs, kept
      // apart by row-level security. Created with: npm run hyperdrive:create -- dedicated
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: e.hyperdriveEnterprise }),
      // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
      // Per environment (environments.ts).
      SETTINGS_CACHE: bindings.kv({ id: e.settingsKv }),
      // Workers AI, for @cf/baai/bge-m3 embeddings (1,024 numbers per text). No ID: the
      // binding belongs to the account. Always remote, even in npm run dev.
      AI: bindings.ai(),
      // Which embedder the server uses: "bge-m3" (the real model). The tests set "test",
      // a deterministic embedder that needs no network (src/search/embed.ts).
      EMBEDDER: bindings.text("bge-m3"),
      // The Worker's public URL. Not a secret.
      // The second account's workers.dev subdomain.
      BETTER_AUTH_URL: bindings.text(e.url),
      // Step 11: this Worker's own UserState objects. Each is named org:<orgId>:user:<userId>
      // (tenantObjectName), never from tool input.
      USER_STATE: bindings.durableObject({ worker: e.worker, exportName: "UserState" }),
      // Step 12: the producer side of the order-imports queue (bulk_import_orders sends here).
      // The step number in the name keeps later steps, which copy this config, from
      // consuming this step's messages.
      ORDER_IMPORTS: bindings.queue({ name: `${e.worker}-order-imports` }),
      // Step 15: the producer side of the events queue (requestPublish, publish).
      EVENTS: bindings.queue({ name: `${e.worker}-events` }),
      // Step 13: starts and finds runs of the sales-report Workflow (start_sales_report,
      // get_report_status, approve_report). Step 14: also generate_sales_report and the
      // tasks/* methods, which find each task's run by its ID and can terminate it.
      SALES_REPORT: bindings.workflow({
        name: `${e.worker}-sales-report`,
        worker: e.worker,
        exportName: "SalesReportWorkflow",
      }),
      // Step 20: each company's CompanyUsage object, named org:<orgId> (src/state/limits.ts).
      COMPANY_USAGE: bindings.durableObject({ worker: e.worker, exportName: "CompanyUsage" }),
      // Step 20: "false" for a ChatGPT directory listing, which may not promote upgrades or
      // link to checkout (OpenAI's guidelines, section 5.1). Limits still apply.
      SHOW_UPGRADE_LINKS: bindings.text("true"),
      // Secret: set by you, never by Claude, and never committed.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Step 20: Stripe TEST-mode keys (sk_test_..., whsec_...). Secrets, set by you.
      STRIPE_SECRET_KEY: bindings.secret(),
      STRIPE_WEBHOOK_SECRET: bindings.secret(),
    },
  },
};
});
