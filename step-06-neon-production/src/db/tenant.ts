import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * The ONLY way tools reach the sales database.
 *
 * forTenant(orgId, work) connects through Hyperdrive (as stockroom_connector), opens a
 * transaction, sets the company for that transaction only, runs the tool's queries and
 * commits. If anything throws, it rolls back, so a write never half-succeeds.
 *
 * Why set_config(..., true): the third argument makes the setting LOCAL to the
 * transaction. Hyperdrive reuses connections between requests; a session-wide SET would
 * stay on the connection and the next request (maybe another company's) would inherit
 * it. A local setting ends with COMMIT or ROLLBACK (book lesson 19.9).
 *
 * The orgId must come from the verified token (Identity.orgId), never from tool input.
 */
export type Db = Pick<Client, "query">;

export async function forTenant<T>(orgId: string, work: (db: Db) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the company from the verified token.");
  // A new Client per call is what Hyperdrive expects: the Worker opens a cheap local
  // connection, and Hyperdrive keeps the real connections to Neon warm in its pool.
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  let closing = false;
  client.on("error", (error) => {
    // Closing the socket ends its pending read with "socket has been closed": expected.
    if (!closing) console.error("postgres connection error:", safeError(error));
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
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
