import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext } from "./context";
import { span } from "../observability/span";

/**
 * The tenant router and the ONLY way tools reach business data.
 *
 * forTenant(ctx, work) picks the company's database from its tenant context: shared-tier
 * companies go through the shared Hyperdrive config (HYPERDRIVE) to the shared tables; a
 * dedicated-tier company goes through its own Hyperdrive config (HYPERDRIVE_ENTERPRISE)
 * to its own database. Either way it connects as stockroom_connector, opens a
 * transaction, sets the company for that transaction only, runs the tool's queries and
 * commits (or rolls back). Tools never know which tier they are using.
 *
 * Row-level security stays on in the dedicated database too: the same migrations run in
 * every tenant database, so a dedicated company still has the second guard.
 *
 * Why set_config(..., true): the third argument makes the setting LOCAL to the
 * transaction. Hyperdrive reuses connections between requests; a session-wide SET would
 * stay on the connection and the next request (maybe another company's) would inherit
 * it. A local setting ends with COMMIT or ROLLBACK (book lesson 19.9).
 */
export type Db = Pick<Client, "query">;

/** The connection string for a company's database. Unknown binding: fail closed. */
export function connectionStringFor(ctx: Pick<TenantContext, "tier" | "database">): string {
  if (ctx.tier === "shared" && ctx.database === "HYPERDRIVE") return env.HYPERDRIVE.connectionString;
  if (ctx.tier === "dedicated" && ctx.database === "HYPERDRIVE_ENTERPRISE") return env.HYPERDRIVE_ENTERPRISE.connectionString;
  throw new Error("This company's database setting is not one this server knows.");
}

export async function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "tier" | "database"> & { requestId?: string },
  work: (db: Db) => Promise<T>,
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs the company from the verified token.");
  // One log line per transaction, starting with the company, so the logs show which
  // database each company's queries reached (Workers Logs, or npx cf observability tail).
  // No rows, no SQL, no user data.
  console.log(JSON.stringify({ event: "tenant_db", org: `org:${ctx.orgId}`, tier: ctx.tier, database: ctx.database, requestId: ctx.requestId }));
  // A new Client per call is what Hyperdrive expects: the Worker opens a cheap local
  // connection, and Hyperdrive keeps the real connections to Neon warm in its pool.
  const client = new Client({ connectionString: connectionStringFor(ctx) });
  let closing = false;
  client.on("error", (error) => {
    // Closing the socket ends its pending read with "socket has been closed": expected.
    if (!closing) console.error("postgres connection error:", safeError(error));
  });
  // Step 17: one span per tenant transaction (connect, queries, commit or rollback).
  return span("tenant_transaction", "db", { org: `org:${ctx.orgId}`, requestId: ctx.requestId }, async () => {
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      closing = true;
      await client.end().catch(() => {});
    }
  });
}

/**
 * What we log about a database error: its class and code, never its detail. A Postgres
 * error's `detail` can quote row values ("Key (org_id, email)=(...) already exists"),
 * and rows must not end up in logs (book lesson 19.10).
 */
export function safeError(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as { name?: unknown; code?: unknown; constraint?: unknown };
    return [e.name, e.code, e.constraint].filter((x) => typeof x === "string").join(" ") || "unknown error";
  }
  return "unknown error";
}

/** A clear, recoverable tool error instead of an opaque exception. No rows, no SQL. */
export function databaseError(error: unknown) {
  console.error("database error:", safeError(error));
  return toolError(
    "The inventory database could not be reached or returned an error. Nothing was changed. Try again in a moment; if it keeps failing, tell the user the inventory data is unavailable right now.",
  );
}

export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
