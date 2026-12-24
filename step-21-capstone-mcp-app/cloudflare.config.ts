import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { environmentFor } from "./environments.ts";

/**
 * The capstone: Stockroom Inventory, its own Worker (learn-mcp-step-21) in two
 * environments chosen with `cf deploy --mode <mode>`: production (no mode) and staging.
 * Every resource is its own (environments.ts): its D1 sign-in database, settings KV, Neon
 * project and Hyperdrive configs. Nothing is shared with steps 1 to 20, which stay live
 * while they are graded.
 *
 * On the SECOND Cloudflare account (this folder is bound to it with
 * `npx cf auth activate second-account`), because steps 4 to 13 used the first account's
 * free D1 and Hyperdrive limits.
 *
 * Two tenant databases in the capstone's Neon project:
 *   - neondb               the SHARED database: most companies, kept apart by row-level security
 *   - stockroom_enterprise a DEDICATED database for an enterprise company (the same migrations)
 * The Worker holds no connection string: it reaches each only through its Hyperdrive
 * binding, as stockroom_connector. The tenant router (src/tenant/db.ts) picks between them.
 *
 * No queues, Workflows or Workers AI: the capstone's chosen extras are skills (step 10) and
 * Durable Objects (step 11). NOTES.md says why the others were left out.
 */
export default defineConfig(({ mode }) => {
  const e = environmentFor(mode);
  return {
    worker: {
      name: e.worker,
      domains: e.domains,
      // The day this step was created was 2026-12-24 (UTC), but the pinned workerd (tests and
      // cf dev) supports dates up to 2026-12-22, so this is the newest date it can run.
      compatibilityDate: "2026-12-22",
      entrypoint,
      // Workers Logs (every console.log line, kept and searchable) and traces, all sampled.
      observability: { enabled: true, headSamplingRate: 1, logs: { enabled: true, invocationLogs: true }, traces: { enabled: true, headSamplingRate: 1 } },
      // Extra 2: UserState, one per user per company (the draft purchase order and the
      // write rate limit), with SQLite storage.
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        // Auth data only.
        AUTH_DB: bindings.d1({ id: e.authDb }),
        // The shared database (neondb), query caching off. Created with: npm run hyperdrive:create -- shared
        HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdrive }),
        // The enterprise company's own database. Created with: npm run hyperdrive:create -- dedicated
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: e.hyperdriveEnterprise }),
        // Per-company settings cache, keys org:<orgId>:settings (built only by tenantKey).
        SETTINGS_CACHE: bindings.kv({ id: e.settingsKv }),
        // The Worker's public URL. Not a secret.
        BETTER_AUTH_URL: bindings.text(e.url),
        // Each object is named org:<orgId>:user:<userId> (tenantObjectName), never from tool input.
        USER_STATE: bindings.durableObject({ worker: e.worker, exportName: "UserState" }),
        // Secret: set by you, never by Claude, and never committed.
        BETTER_AUTH_SECRET: bindings.secret(),
      },
    },
  };
});
