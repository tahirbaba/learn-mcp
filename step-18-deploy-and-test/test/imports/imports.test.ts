import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { beforeAll, describe, expect, it } from "vitest";
import { checkRow, handleDeadLetter, handleImportMessage, IMPORT_QUEUE, type ImportMessage } from "../../src/imports/consumer";
import { batches, MAX_ROWS, parseCsv } from "../../src/imports/csv";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool } from "../mcp";
import { addMember, signUp, tokenFor } from "../users";

/**
 * Step 12: bulk imports through a queue. The CSV checks, the whole path through /mcp and
 * the real local queue consumer, idempotent redelivery, tenant isolation, a removed user
 * mid-import, and the dead-letter handler.
 */

describe("CSV parsing (no database needed)", () => {
  it("reads rows, quoted cells and an optional order_date column", () => {
    const parsed = parseCsv('customer_email,product,quantity,order_date\norders@a.example,"Tea, green",3,2026-12-01\n\nb@b.example,Sugar 1kg,1,\n');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toEqual([
      { row_no: 1, customer_email: "orders@a.example", product: "Tea, green", quantity: "3", order_date: "2026-12-01" },
      { row_no: 2, customer_email: "b@b.example", product: "Sugar 1kg", quantity: "1", order_date: "" },
    ]);
  });

  it("refuses a missing column, an empty file and too many rows, with a clear message", () => {
    const noQty = parseCsv("customer_email,product\na@a.example,Tea\n");
    expect(noQty.ok).toBe(false);
    expect(!noQty.ok && noQty.error).toMatch(/quantity/);
    expect(parseCsv("customer_email,product,quantity\n").ok).toBe(false);
    const big = ["customer_email,product,quantity", ...Array.from({ length: MAX_ROWS + 1 }, () => "a@a.example,Tea,1")].join("\n");
    const tooBig = parseCsv(big);
    expect(tooBig.ok).toBe(false);
    expect(!tooBig.ok && tooBig.error).toMatch(/500/);
  });

  it("splits rows into batches of 50 and checks each row on its own", () => {
    expect(batches(Array.from({ length: 120 }, (_, i) => i)).map((b) => b.length)).toEqual([50, 50, 20]);
    const base = { row_no: 1, customer_email: "a@a.example", product: "Tea", quantity: "2", order_date: "" };
    expect(checkRow(base).ok).toBe(true);
    expect(checkRow({ ...base, quantity: "0" }).ok).toBe(false);
    expect(checkRow({ ...base, quantity: "two" }).ok).toBe(false);
    expect(checkRow({ ...base, customer_email: "not-an-email" }).ok).toBe(false);
    expect(checkRow({ ...base, order_date: "2026-13-40" }).ok).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("bulk imports through /mcp and the queue", () => {
  let alice: { id: string; email: string; orgId: string };
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Import A");
    const bob = await signUp("Import B");
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  const orderCount = async (orgId: string) =>
    (await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId], orgId))[0].n;

  /**
   * Delivers messages to the Worker's real queue() handler, the way the Queues runtime
   * would. (The local queue in the test runtime doesn't run its consumer on its own, so
   * the test plays the part of the queue: the tool's send is checked, the delivery here.)
   */
  async function deliver(bodies: ImportMessage[], queue = IMPORT_QUEUE) {
    const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `msg-${i}`, timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch, env, ctx);
    return getQueueResult(batch, ctx);
  }

  it("imports good rows, reports bad ones by row number, and finishes", async () => {
    const before = await orderCount(alice.orgId);
    const csv = [
      "customer_email,product,quantity",
      "orders@karachifoods.example,Green Tea 500g,2",
      "orders@karachifoods.example,Gold Bar,1",
      "orders@karachifoods.example,Sugar 1kg,0",
      "orders@karachifoods.example,Sugar 1kg,4",
    ].join("\n");
    const started = await callTool("bulk_import_orders", { csv }, tokenA);
    expect(started.isError, JSON.stringify(started.content)).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ total_rows: 4, batches: 1 });
    const importId = started.structuredContent!.import_id as string;

    // Queued, not yet saved: the tool returned before any row was imported.
    const waiting = await callTool("get_import_status", { import_id: importId }, tokenA);
    expect(waiting.structuredContent).toMatchObject({ status: "running", rows_waiting: 4, finished: false });

    // The queue delivers the batch (the same rows and envelope the tool sent).
    const parsed = parseCsv(csv);
    if (!parsed.ok) throw new Error(parsed.error);
    const result = await deliver([{ envelope: { orgId: alice.orgId, userId: alice.id, requestId: crypto.randomUUID() }, importId, rows: parsed.rows }]);
    expect(result.explicitAcks).toEqual(["msg-0"]);
    expect(result.retryMessages).toEqual([]);

    const status = await callTool("get_import_status", { import_id: importId }, tokenA);
    expect(status.structuredContent).toMatchObject({ status: "done", total_rows: 4, rows_done: 2, rows_failed: 2, rows_waiting: 0 });
    const failed = status.structuredContent!.failed_rows as { row: number; reason: string }[];
    expect(failed.map((r) => r.row)).toEqual([2, 3]);
    expect(failed[0].reason).toMatch(/Gold Bar/);
    expect(await orderCount(alice.orgId)).toBe(before + 2);

    // Without an ID, status reports the user's latest import.
    expect((await callTool("get_import_status", {}, tokenA)).structuredContent).toMatchObject({ import_id: importId });
    // Another company can't see it, even with the ID.
    const other = await callTool("get_import_status", { import_id: importId }, tokenB);
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toMatch(/No import/);
  });

  it("refuses a bad CSV before queueing anything", async () => {
    const result = await callTool("bulk_import_orders", { csv: "email,item\nx,y" }, tokenA);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/customer_email/);
  });

  /** Records an import row directly (as the tool would) so the consumer can be called by hand. */
  async function startImport(user: { id: string; orgId: string }, rows: ImportMessage["rows"]) {
    const importId = crypto.randomUUID();
    await query(
      "INSERT INTO imports (org_id, import_id, created_by, status, total_rows) VALUES ($1, $2, $3, 'running', $4)",
      [user.orgId, importId, user.id, rows.length],
      user.orgId,
    );
    const message: ImportMessage = { envelope: { orgId: user.orgId, userId: user.id, requestId: crypto.randomUUID() }, importId, rows };
    return { importId, message };
  }
  const row = (row_no: number, product = "Sugar 1kg") => ({ row_no, customer_email: "orders@karachifoods.example", product, quantity: "1", order_date: "" });

  it("is idempotent: the same message delivered twice creates each order once", async () => {
    const before = await orderCount(alice.orgId);
    const { message } = await startImport(alice, [row(1), row(2)]);
    expect(await handleImportMessage(message)).toBe("ok");
    expect(await handleImportMessage(message)).toBe("ok");
    expect(await orderCount(alice.orgId)).toBe(before + 2);
  });

  it("removed mid-import: the first batch is saved, the remaining batch is refused, not written", async () => {
    const carol = await signUp("Import C");
    await addMember(alice.orgId, carol.id, "member");
    const { importId, message } = await startImport({ id: carol.id, orgId: alice.orgId }, [row(1), row(2), row(3), row(4)]);
    const first = { ...message, rows: message.rows.slice(0, 2) };
    const second = { ...message, rows: message.rows.slice(2) };

    const before = await orderCount(alice.orgId);
    expect((await deliver([first])).explicitAcks).toEqual(["msg-0"]);
    expect(await orderCount(alice.orgId)).toBe(before + 2);

    // An admin removes Carol while her import is still running.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.id, alice.orgId).run();

    // The second batch is acknowledged (retrying won't help) but writes nothing.
    expect(await handleImportMessage(second)).toBe("dropped");
    expect(await orderCount(alice.orgId)).toBe(before + 2);
    const [found] = await query<{ status: string; refused_reason: string; rows: number }>(
      "SELECT i.status, i.refused_reason, (SELECT count(*)::int FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id) AS rows FROM imports i WHERE i.org_id = $1 AND i.import_id = $2",
      [alice.orgId, importId],
      alice.orgId,
    );
    expect(found).toMatchObject({ status: "refused", rows: 2 });
    expect(found.refused_reason).toMatch(/no longer a member/);
  });

  it("refuses a message whose envelope names another company's import", async () => {
    const { message } = await startImport(alice, [row(1)]);
    const bobsView = { ...message, envelope: { ...message.envelope, orgId: "some-other-org" } };
    const before = await orderCount(alice.orgId);
    expect(await handleImportMessage(bobsView)).toBe("dropped");
    expect(await orderCount(alice.orgId)).toBe(before);
  });

  it("the dead-letter handler marks the rows failed so the import can finish", async () => {
    const { importId, message } = await startImport(alice, [row(1), row(2)]);
    await handleDeadLetter(message);
    const status = await callTool("get_import_status", { import_id: importId }, tokenA);
    expect(status.structuredContent).toMatchObject({ status: "done", rows_failed: 2, rows_done: 0, finished: true });
  });
});
