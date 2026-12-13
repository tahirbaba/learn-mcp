import { env } from "cloudflare:workers";
import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant, safeError } from "../tenant/db";
import { REPORT_SQL } from "./queries";
import { type ReportRow, reportResult, yearsOf } from "./view";
import { CONFIRM_EVENT, CONFIRM_TIMEOUT, type ConfirmEvent } from "./workflow";

/**
 * Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663, protocol
 * revision 2026-07-28) for the sales-report Workflow.
 *
 * One task = one Workflow instance = one sales_reports row, all with the same ID (the
 * run_id). The server keeps NO task state in memory: tasks/get reads the row the
 * Workflow's steps keep up to date, so any copy of this stateless Worker can answer for
 * any task. The Workflow status maps to the task status like this:
 *
 *   running                          → working          (statusMessage: the step and pages read)
 *   awaiting_confirmation            → input_required   (inputRequests: an elicitation form)
 *   awaiting_approval, published     → completed        (result: the report, as a tool result)
 *   refused, expired                 → completed        (result with isError: a tool-level failure)
 *   failed                           → failed           (error: a JSON-RPC error)
 *   cancelled                        → cancelled
 *
 * Ownership, on every call: the row is looked up by (the caller's company, task ID), with
 * row-level security on, so another company's task ID finds nothing and gets the same
 * "Task not found" as an ID that never existed. Within the company, tasks/get and
 * tasks/cancel are for the user who started the task or an admin; tasks/update (the
 * answer to the confirmation) only for the user who started it.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
/** The key of the confirmation request. Used once per task, as the spec requires. */
export const CONFIRM_KEY = "confirm_report_size";
/** How long a task is kept: as long as the report waits for approval. */
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How often a client should poll. A page step takes about a second. */
const POLL_MS = 3000;

type ClientCaps = { extensions?: Record<string, unknown> } | undefined;

/** Did THIS request declare the Tasks extension? Capabilities travel with each request since 2026-07-28. */
export function clientHasTasks(request: ServerContext): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES] as ClientCaps;
  return Boolean(caps?.extensions?.[TASKS_EXTENSION]);
}

/** The answer to tools/call when a task was made: resultType "task" plus the seed state. */
export function createTaskResult(taskId: string, statusMessage: string) {
  const now = new Date().toISOString();
  return { resultType: "task", taskId, status: "working", statusMessage, createdAt: now, lastUpdatedAt: now, ttlMs: TTL_MS, pollIntervalMs: POLL_MS };
}

const iso = (value: Date | string) => new Date(value).toISOString();

/** The confirmation the task asks for, as an MCP elicitation form request. */
function confirmationRequest(row: ReportRow) {
  const orders = row.order_count ?? 0;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This sales report covers ${yearsOf(row)}: ${row.to_year - row.year + 1} years and ${orders} orders, more than the usual one year. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: `Yes to build the ${yearsOf(row)} report, no to cancel it.` },
        },
        required: ["confirm"],
      },
    },
  };
}

/** A sales_reports row as a task (the spec's DetailedTask), for tasks/get. */
export function taskOf(row: ReportRow): Record<string, unknown> {
  const base = { taskId: row.run_id, createdAt: iso(row.created_at), lastUpdatedAt: iso(row.updated_at), ttlMs: TTL_MS, pollIntervalMs: POLL_MS };
  const message = reportResult(row).content[0]!.text.split("\n")[0]!;
  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: message };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: `Waiting for you to confirm the report's size (up to ${CONFIRM_TIMEOUT}).`,
        inputRequests: { [CONFIRM_KEY]: confirmationRequest(row) },
      };
    case "awaiting_approval":
    case "published":
      return { ...base, status: "completed", statusMessage: message, result: { ...reportResult(row), isError: false } };
    case "refused":
    case "expired":
      // The job ran but could not finish its business: a tool-level failure, so the spec
      // says "completed" with isError in the result, not the protocol-level "failed".
      return { ...base, status: "completed", statusMessage: row.refused_reason ?? message, result: { ...reportResult(row), isError: true } };
    case "failed":
      return {
        ...base,
        status: "failed",
        statusMessage: row.refused_reason ?? "The report job failed.",
        error: { code: ProtocolErrorCode.InternalError, message: row.refused_reason ?? "The report job failed." },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.refused_reason ?? "Cancelled." };
  }
}

/** The same error for a task that never existed and one that belongs to someone else. */
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

/** A client that didn't declare the extension on this request may not use the task methods. */
function requireTasks(request: ServerContext): void {
  if (!clientHasTasks(request)) {
    throw new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
}

/** Finds the caller's task, or throws "Task not found". Starter or admin, unless onlyStarter. */
async function ownTask(ctx: TenantContext, taskId: string, onlyStarter = false): Promise<ReportRow> {
  // A malformed ID can't be a task; checked first so it never reaches the uuid cast in SQL.
  if (!z.uuid().safeParse(taskId).success) throw notFound();
  let row: ReportRow | undefined;
  try {
    row = await forTenant(ctx, async (db) => (await db.query(REPORT_SQL.FIND, [ctx.orgId, taskId])).rows[0] as ReportRow | undefined);
  } catch (error) {
    console.error(JSON.stringify({ event: "task_lookup_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database did not answer. Try again in a moment.");
  }
  if (!row) throw notFound();
  const isStarter = row.created_by === ctx.userId;
  if (!isStarter && (onlyStarter || ctx.role !== "admin")) throw notFound();
  return row;
}

const TaskIdParams = z.object({ taskId: z.string().min(1).max(100) });
// The SDK lifts inputResponses out of the params into request.mcpReq.inputResponses (the
// same place as a multi-round-trip retry's), so the params schema leaves it optional.
const UpdateParams = TaskIdParams.extend({ inputResponses: z.record(z.string(), z.unknown()).optional() });
/** The client's answer to the elicitation form (untrusted input, so checked here). */
const ConfirmAnswer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean() }).partial().optional() });

export function registerTaskHandlers(server: McpServer, ctx: TenantContext): void {
  // Advertised in server/discover, so clients know this server can answer with tasks.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: TaskIdParams }, async ({ taskId }, request) => {
    requireTasks(request);
    const row = await ownTask(ctx, taskId);
    return { resultType: "complete", ...taskOf(row) };
  });

  server.server.setRequestHandler("tasks/update", { params: UpdateParams }, async ({ taskId, inputResponses }, request) => {
    requireTasks(request);
    // Only the person who started the report may answer for it.
    const row = await ownTask(ctx, taskId, true);
    const responses = request.mcpReq.inputResponses ?? inputResponses ?? {};
    const parsed = ConfirmAnswer.safeParse(responses[CONFIRM_KEY]);
    // The spec: ignore responses to keys that aren't outstanding, and acknowledge.
    if (row.status !== "awaiting_confirmation" || !parsed.success) return { resultType: "complete" };
    const accept = parsed.data.action === "accept" && parsed.data.content?.confirm === true;
    try {
      const instance = await env.SALES_REPORT.get(taskId);
      const payload: ConfirmEvent = { userId: ctx.userId, accept, requestId: ctx.requestId };
      await instance.sendEvent({ type: CONFIRM_EVENT, payload });
    } catch (error) {
      console.error(JSON.stringify({ event: "task_update_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the report job. Try again in a moment.");
    }
    return { resultType: "complete" };
  });

  server.server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async ({ taskId }, request) => {
    requireTasks(request);
    const row = await ownTask(ctx, taskId);
    const who = row.created_by === ctx.userId ? "you" : "an admin of the company";
    // Mark it cancelled first (only if no report exists yet), then stop the Workflow run, so
    // a step that is still running can't move it on: every later update needs 'running'.
    const changed = await forTenant(ctx, async (db) => (await db.query(REPORT_SQL.CANCEL, [ctx.orgId, taskId, `Cancelled by ${who}.`])).rowCount ?? 0);
    if (changed > 0) {
      try {
        const instance = await env.SALES_REPORT.get(taskId);
        await instance.terminate();
      } catch (error) {
        // Already finished or gone: the row says cancelled, and nothing more will run.
        console.warn(JSON.stringify({ event: "task_terminate_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
      }
      console.log(JSON.stringify({ event: "task_cancelled", org: `org:${ctx.orgId}`, taskId, requestId: ctx.requestId }));
    }
    return { resultType: "complete" };
  });
}
