import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteLimit } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant, toolError } from "../tenant/db";
import { envelopeFor } from "../tenant/keys";
import type { ImportMessage } from "./consumer";
import { BATCH_SIZE, batches, MAX_CSV_BYTES, MAX_ROWS, parseCsv } from "./csv";
import { IMPORT_SQL } from "./queries";
import { span } from "../observability/span";
import { confirmationTokenInput } from "../security/confirm";
import { planFor, planRefusal } from "../billing/plans";
import { showUpgradeLinks } from "../billing/meter";

/**
 * Step 12: bulk_import_orders hands the work to a queue and answers at once with an
 * import ID; the queue consumer (consumer.ts) saves the rows in the background.
 * get_import_status reports progress. Both see only the caller's own imports.
 */

const text = (t: string) => [{ type: "text" as const, text: t }];
const MAX_FAILED_SHOWN = 10;

const Status = z.object({
  import_id: z.string(),
  status: z.enum(["running", "done", "refused"]),
  total_rows: z.number().int(),
  rows_done: z.number().int(),
  rows_failed: z.number().int(),
  rows_waiting: z.number().int(),
  finished: z.boolean(),
  refused_reason: z.string().nullable(),
  failed_rows: z.array(z.object({ row: z.number().int(), reason: z.string() })),
  more_failed_rows: z.number().int(),
});

export function registerImportTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description: `Imports many orders at once from CSV text, in the background. The first line must be the header customer_email,product,quantity (optionally order_date, YYYY-MM-DD; empty means today). Each row becomes one order with one product line at the product's current list price. At most ${MAX_ROWS} rows and ${MAX_CSV_BYTES / 1024} KB. Returns an import_id at once; the rows are saved over the next seconds to minutes. Then call get_import_status with that import_id to report how many rows were saved and why any failed. Confirm with the user before importing.`,
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_CSV_BYTES).describe("The CSV text, header line first."),
        // Step 20: a large import on a small plan asks first (src/billing/meter.ts).
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({ import_id: z.string(), total_rows: z.number().int(), batches: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const parsed = parseCsv(csv);
      if (!parsed.ok) return toolError(parsed.error);
      // Step 20: the plan sets how many rows one import may have.
      const refused = planRefusal(await planFor(ctx), { importRows: parsed.rows.length });
      if (refused) return toolError(`${refused} Nothing was imported. Split the file into smaller imports${showUpgradeLinks() ? ", or ask a company admin to upgrade" : ""}.`);

      const importId = crypto.randomUUID();
      try {
        await forTenant(ctx, (db) => db.query(IMPORT_SQL.CREATE, [ctx.orgId, importId, ctx.userId, parsed.rows.length]));
      } catch (error) {
        return databaseError(error);
      }
      // Every message carries the tenant envelope; the consumer re-checks it.
      const envelope = envelopeFor(ctx);
      const parts = batches(parsed.rows);
      try {
        await span("imports.send_batches", "queue", { org: `org:${ctx.orgId}`, requestId: ctx.requestId }, () =>
          env.ORDER_IMPORTS.sendBatch(parts.map((rows) => ({ body: { envelope, importId, rows } satisfies ImportMessage }))),
        );
      } catch (error) {
        await forTenant(ctx, (db) => db.query(IMPORT_SQL.REFUSE, [ctx.orgId, importId, "The import could not be queued. Nothing was imported; try again."])).catch(() => {});
        console.error(JSON.stringify({ event: "import_send_failed", org: `org:${ctx.orgId}`, error: String(error).slice(0, 200) }));
        return toolError("The import could not be queued, so nothing was imported. Try again in a moment.");
      }
      return {
        content: text(
          `Import ${importId} started: ${parsed.rows.length} rows in ${parts.length} batch${parts.length === 1 ? "" : "es"} of up to ${BATCH_SIZE}. The rows are being saved in the background; call get_import_status with this import_id to see progress and any failed rows.`,
        ),
        structuredContent: { import_id: importId, total_rows: parsed.rows.length, batches: parts.length },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check a bulk import",
      description:
        "Reports a bulk order import started by the signed-in user: rows saved, rows failed with their reasons (the first few), rows still waiting, and whether it has finished. Leave import_id out for the user's most recent import. If it isn't finished, wait a little and check again rather than calling repeatedly.",
      inputSchema: z.object({
        import_id: z.uuid().optional().describe("The import_id that bulk_import_orders returned. Leave out for the latest import."),
      }),
      outputSchema: Status,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      try {
        const report = await forTenant(ctx, async (db) => {
          const found = import_id
            ? (await db.query(IMPORT_SQL.FIND_FOR_USER, [ctx.orgId, import_id, ctx.userId])).rows[0]
            : (await db.query(IMPORT_SQL.LATEST_FOR_USER, [ctx.orgId, ctx.userId])).rows[0];
          if (!found) return null;
          const counts = (await db.query(IMPORT_SQL.COUNTS, [ctx.orgId, found.import_id])).rows[0] as { done: number; failed: number };
          const failed = (await db.query(IMPORT_SQL.FAILED_ROWS, [ctx.orgId, found.import_id, MAX_FAILED_SHOWN])).rows as { row_no: number; reason: string }[];
          return { found, counts, failed };
        });
        // The same answer whether the import doesn't exist or is someone else's.
        if (!report) return toolError(import_id ? "No import with that ID was found for you." : "You haven't started any imports yet.");
        const { found, counts, failed } = report;
        const total = Number(found.total_rows);
        const status = {
          import_id: String(found.import_id),
          status: found.status as "running" | "done" | "refused",
          total_rows: total,
          rows_done: counts.done,
          rows_failed: counts.failed,
          rows_waiting: found.status === "running" ? Math.max(0, total - counts.done - counts.failed) : 0,
          finished: found.status !== "running",
          refused_reason: (found.refused_reason as string | null) ?? null,
          failed_rows: failed.map((f) => ({ row: f.row_no, reason: f.reason })),
          more_failed_rows: Math.max(0, counts.failed - failed.length),
        };
        const head =
          status.status === "refused"
            ? `Import ${status.import_id} was stopped: ${status.refused_reason}`
            : `Import ${status.import_id} is ${status.finished ? "finished" : "still running"}: ${status.rows_done} of ${total} rows saved, ${status.rows_failed} failed${status.rows_waiting ? `, ${status.rows_waiting} waiting` : ""}.`;
        const lines = status.failed_rows.map((f) => `- row ${f.row}: ${f.reason}`);
        if (status.more_failed_rows) lines.push(`- … and ${status.more_failed_rows} more failed rows`);
        return { content: text([head, ...lines].join("\n")), structuredContent: status };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
