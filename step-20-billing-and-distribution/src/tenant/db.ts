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
 * Step 20: billing data. A company's plan, Checkout sessions and processed Stripe events
 * are the platform's record of its customer, kept in the SHARED database for every
 * company, whatever its tier (db/migrations/0015_billing.sql). Same transaction and
 * tenant setting as forTenant, so row-level security still sees only this company.
 */
export function forBilling<T>(orgId: string, requestId: string | undefined, work: (db: Db) => Promise<T>): Promise<T> {
  return forTenant({ orgId, tier: "shared", database: "HYPERDRIVE", requestId }, work);
}

/**
 * Step 20: the Stripe webhook's ONE narrow lookup. The webhook has no signed-in user, so
 * no tenant is set and tenant_isolation hides every row. This sets app.checkout_session
 * (or app.stripe_subscription) to the ID from a signature-verified event, which the
 * webhook_lookup policy matches against that one row, and reads only its org_id.
 * Returns null when no Checkout session this server created has that ID.
 */
export async function findBillingCompany(by: { sessionId: string } | { subscriptionId: string }): Promise<string | null> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("postgres connection error:", safeError(error));
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    const [setting, value, column] =
      "sessionId" in by ? ["app.checkout_session", by.sessionId, "session_id"] : ["app.stripe_subscription", by.subscriptionId, "subscription_id"];
    await client.query("SELECT set_config($1, $2, true)", [setting, value]);
    const row = (await client.query<{ org_id: string }>(`SELECT org_id FROM checkout_sessions WHERE ${column} = $1`, [value])).rows[0];
    await client.query("COMMIT");
    return row?.org_id ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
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
    "The sales database could not be reached or returned an error. Try again in a moment; if it keeps failing, tell the user the sales data is unavailable right now.",
  );
}

export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
