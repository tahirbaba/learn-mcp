import { env } from "cloudflare:workers";
import { planFor, planRefusal } from "../billing/plans";
import { NotFound, todayLocal, writeOrder } from "../orders/tools";
import { DATABASE_BINDINGS, type DatabaseBinding, resolveTenant, type Role, type TenantContext, type Tier } from "../tenant/context";
import { type Db, forTenant, safeError } from "../tenant/db";
import type { TenantEnvelope } from "../tenant/keys";
import type { CsvRow } from "./csv";
import { IMPORT_SQL } from "./queries";
import { requestPublish } from "../events/publish";

/**
 * The queue consumers (step 12). Delivery is AT LEAST ONCE: a message can arrive twice,
 * or be retried after half its rows were written. So each row's order and its import_rows
 * record are written in ONE transaction, and a row that already has a record is skipped.
 *
 * What retries and what doesn't:
 * - The database can't be reached, or a query fails: throw, so the message is retried
 *   (3 times, 30 s apart), then goes to the dead-letter queue.
 * - A bad row (unknown customer or product, bad quantity or date): NOT retried. Trying
 *   again would fail the same way, so the row is recorded as failed with the reason.
 * - A malformed message, or one whose import isn't this company's: acknowledged and
 *   logged, never retried, and nothing is written.
 */

export const IMPORT_QUEUE = "learn-mcp-step-20-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-20-order-imports-dlq";

/** Step 18: production's and staging's dead-letter queues both end in "-dlq". */
export function isDeadLetterQueue(name: string): boolean {
  return name.endsWith("-dlq");
}

/** Who may import orders: anyone who may create orders, which today is every member. */
export const IMPORT_ROLES: readonly Role[] = ["admin", "member"];

export type ImportMessage = { envelope: TenantEnvelope; importId: string; rows: CsvRow[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{1,20}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isImportMessage(body: unknown): body is ImportMessage {
  const m = body as ImportMessage;
  return (
    !!m &&
    typeof m.importId === "string" &&
    UUID.test(m.importId) &&
    typeof m.envelope?.orgId === "string" &&
    typeof m.envelope?.userId === "string" &&
    Array.isArray(m.rows)
  );
}

/**
 * Where a company's data lives, read without a membership check. Used ONLY to record
 * that an import was refused or that its rows ran out of retries: bookkeeping in that
 * company's own imports, never an order. Every order is written under resolveTenant.
 */
export async function bookkeepingContext(envelope: TenantEnvelope): Promise<TenantContext | null> {
  const row = await env.AUTH_DB.prepare("SELECT tier, databaseBinding FROM tenant WHERE organizationId = ?")
    .bind(envelope.orgId)
    .first<{ tier: string | null; databaseBinding: string | null }>();
  const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
  const database = (row?.databaseBinding ?? "HYPERDRIVE") as DatabaseBinding;
  if (!DATABASE_BINDINGS.includes(database)) return null;
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier, database, clientId: "queue", requestId: envelope.requestId };
}

/** Checks one row. Returns the order to write, or the reason the row can't be saved. */
export function checkRow(row: CsvRow, today = todayLocal()): { ok: true; customer_email: string; date: string; product: string; quantity: number } | { ok: false; reason: string } {
  if (!EMAIL.test(row.customer_email)) return { ok: false, reason: "customer_email is missing or not an email address." };
  if (!row.product || row.product.length > 120) return { ok: false, reason: "product is missing or longer than 120 characters." };
  if (!/^\d{1,5}$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > 10000) {
    return { ok: false, reason: `quantity "${row.quantity.slice(0, 20)}" must be a whole number from 1 to 10,000.` };
  }
  const date = row.order_date || today;
  if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { ok: false, reason: "order_date must be a real date, YYYY-MM-DD." };
  if (date > today) return { ok: false, reason: `order_date ${date} is in the future.` };
  if (date < "2000-01-01") return { ok: false, reason: "order_date must be in 2000 or later." };
  return { ok: true, customer_email: row.customer_email, date, product: row.product, quantity: Number(row.quantity) };
}

/** Writes one row's order and its outcome in the caller's transaction, unless already done. */
async function importRow(db: Db, orgId: string, importId: string, row: CsvRow, importCreator: string): Promise<"done" | "failed" | "skipped"> {
  if ((await db.query(IMPORT_SQL.ROW_EXISTS, [orgId, importId, row.row_no])).rowCount) return "skipped";
  const checked = checkRow(row);
  if (!checked.ok) {
    await db.query(IMPORT_SQL.RECORD_ROW, [orgId, importId, row.row_no, "failed", null, checked.reason]);
    return "failed";
  }
  try {
    const saved = await writeOrder(db, orgId, {
      customer_email: checked.customer_email,
      date: checked.date,
      items: [{ product: checked.product, quantity: checked.quantity }],
      createdBy: importCreator,
    });
    await db.query(IMPORT_SQL.RECORD_ROW, [orgId, importId, row.row_no, "done", saved.orderRef, null]);
    return "done";
  } catch (error) {
    // NotFound is thrown before writeOrder writes anything, so the transaction is clean.
    if (!(error instanceof NotFound)) throw error;
    await db.query(IMPORT_SQL.RECORD_ROW, [orgId, importId, row.row_no, "failed", null, error.message.slice(0, 300)]);
    return "failed";
  }
}

/** One message from the order-imports queue: up to 50 rows of one import. */
export async function handleImportMessage(body: unknown): Promise<"ok" | "dropped"> {
  if (!isImportMessage(body)) {
    console.error(JSON.stringify({ event: "import_message_dropped", reason: "malformed" }));
    return "dropped";
  }
  const { envelope, importId, rows } = body;

  // Re-check the user NOW, not when the import started: they may have been removed or
  // demoted since. resolveTenant reads their current membership and role.
  const ctx = await resolveTenant({ sub: envelope.userId, org_id: envelope.orgId, azp: "queue" });
  if (!ctx || !IMPORT_ROLES.includes(ctx.role)) {
    const books = await bookkeepingContext(envelope);
    if (books) {
      await forTenant(books, async (db) => {
        const found = (await db.query(IMPORT_SQL.FIND, [envelope.orgId, importId])).rows[0];
        if (found?.created_by === envelope.userId) {
          await db.query(IMPORT_SQL.REFUSE, [envelope.orgId, importId, "Stopped: the user who started this import is no longer a member of the company (or may no longer import orders). No more rows were imported."]);
        }
      });
    }
    console.log(JSON.stringify({ event: "import_refused", org: `org:${envelope.orgId}`, importId, requestId: envelope.requestId }));
    return "dropped";
  }
  const tenant = { ...ctx, requestId: envelope.requestId };
  // Step 20: the plan NOW, not when the import started: it may have been cancelled since.
  const plan = await planFor(tenant);

  const outcome = await forTenant(tenant, async (db) => {
    // The import must exist in THIS company and belong to THIS user, and still be running.
    const found = (await db.query(IMPORT_SQL.FIND_FOR_USER, [tenant.orgId, importId, tenant.userId])).rows[0];
    if (!found) {
      console.error(JSON.stringify({ event: "import_message_dropped", reason: "unknown import", org: `org:${tenant.orgId}` }));
      return "dropped" as const;
    }
    if (found.status !== "running") return "ok" as const;
    const refused = planRefusal(plan, { importRows: Number(found.total_rows) });
    if (refused) {
      await db.query(IMPORT_SQL.REFUSE, [tenant.orgId, importId, `Stopped: ${refused} The company's plan changed after this import started; no more rows were imported.`]);
      console.log(JSON.stringify({ event: "import_refused", reason: "plan", org: `org:${tenant.orgId}`, importId, requestId: envelope.requestId }));
      return "dropped" as const;
    }
    for (const row of rows) await importRow(db, tenant.orgId, importId, row, tenant.userId);
    await db.query(IMPORT_SQL.FINISH_IF_COMPLETE, [tenant.orgId, importId]);
    return "ok" as const;
  });
  // Step 15: the imported orders' events are in the outbox; publish them after the commit.
  if (outcome === "ok") await requestPublish(tenant);
  return outcome;
}

/**
 * One message from the dead-letter queue: its rows ran out of retries. Mark each one
 * failed (rows that did get saved keep their record), so the import still finishes.
 */
export async function handleDeadLetter(body: unknown): Promise<void> {
  if (!isImportMessage(body)) return;
  const books = await bookkeepingContext(body.envelope);
  if (!books) return;
  await forTenant(books, async (db) => {
    const found = (await db.query(IMPORT_SQL.FIND, [books.orgId, body.importId])).rows[0];
    if (found?.created_by !== body.envelope.userId) return;
    for (const row of body.rows) {
      await db.query(IMPORT_SQL.RECORD_ROW, [books.orgId, body.importId, row.row_no, "failed", null, "Could not be saved after several tries (the database was unavailable). Import this row again."]);
    }
    await db.query(IMPORT_SQL.FINISH_IF_COMPLETE, [books.orgId, body.importId]);
  });
}

/** The Worker's queue() handler: one message at a time, ack or retry each. */
export async function handleQueueBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    try {
      if (isDeadLetterQueue(batch.queue)) await handleDeadLetter(message.body);
      else await handleImportMessage(message.body);
      message.ack();
    } catch (error) {
      // A database problem: try this message again later (then the dead-letter queue).
      console.error(JSON.stringify({ event: "import_message_retry", queue: batch.queue, attempts: message.attempts, error: safeError(error) }));
      message.retry();
    }
  }
}
