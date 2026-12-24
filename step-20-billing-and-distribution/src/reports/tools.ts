import { env } from "cloudflare:workers";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteLimit } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant, safeError, toolError } from "../tenant/db";
import { envelopeFor } from "../tenant/keys";
import { uiFor, WIDGETS } from "../widgets/resources";
import { REPORT_SQL } from "./queries";
import { clientHasTasks, createTaskResult } from "./tasks";
import { NEXT, type ReportRow, ReportStatusOutput, reportResult, yearsOf } from "./view";
import { APPROVAL_EVENT, type ApprovalEvent, type ReportParams } from "./workflow";
import { span } from "../observability/span";
import { confirmationTokenInput } from "../security/confirm";
import { planFor, planRefusal } from "../billing/plans";
import { showUpgradeLinks } from "../billing/meter";

/**
 * Step 14: generate_sales_report is the task-based way in. With a client that declares the
 * Tasks extension on its request, it answers at once with a task handle (the Workflow
 * instance ID) and the client follows the task with tasks/get (see tasks.ts). With any
 * other client it falls back to step 13's shape: a run_id to check with get_report_status.
 *
 * Step 13's three tools stay as they were, as the fallback for clients without Tasks:
 * start_sales_report starts a one-year run, get_report_status shows its step and report,
 * approve_report (admins only) sends the approval event that the Workflow's last step
 * waits for. Every lookup is by (the caller's company, run_id), so another company's run
 * ID finds nothing.
 */

const text = (t: string) => [{ type: "text" as const, text: t }];
const RunId = z.uuid().describe("The run_id (task ID) that generate_sales_report or start_sales_report returned.");
/** A report covers at most three calendar years, so one job stays a sensible size. */
const MAX_YEARS = 3;

type Started = { kind: "started"; year: number; toYear: number; orders: number } | { kind: "refused"; message: string };

/**
 * Picks the years, refuses an empty range, and records the run. Shared by both start tools.
 * fromYear defaults to the latest year with orders; toYear defaults to fromYear.
 */
async function recordRun(ctx: TenantContext, runId: string, fromYear?: number, toYear?: number): Promise<Started | null> {
  return forTenant(ctx, async (db) => {
    const latest = (await db.query(REPORT_SQL.LATEST_YEAR, [ctx.orgId])).rows[0]?.y as number | null;
    const from = fromYear ?? (toYear && latest && toYear < latest ? toYear : latest);
    if (!from) return null;
    const to = toYear ?? from;
    if (to < from) return { kind: "refused" as const, message: "to_year must be the same as or after from_year." };
    if (to - from + 1 > MAX_YEARS) return { kind: "refused" as const, message: `A report covers at most ${MAX_YEARS} years. Ask for a shorter range.` };
    // An empty range would only build (and ask an admin to publish) an empty report.
    const [{ n }] = (await db.query(REPORT_SQL.COUNT_ORDERS, [ctx.orgId, from, to])).rows as { n: number }[];
    if (n === 0) {
      const years = from === to ? `${from}` : `${from} to ${to}`;
      const hint = latest ? ` The latest year with orders is ${latest}: start the report for ${latest}, or leave the year out.` : "";
      return { kind: "refused" as const, message: `Your company has no orders in ${years}, so no report was started.${hint}` };
    }
    await db.query(REPORT_SQL.CREATE, [ctx.orgId, runId, ctx.userId, from, to]);
    return { kind: "started" as const, year: from, toYear: to, orders: n };
  });
}

/** Starts the Workflow instance for a recorded run. The instance ID is the run_id. */
async function startWorkflow(ctx: TenantContext, params: ReportParams): Promise<boolean> {
  try {
    await span("reports.start_workflow", "workflow", { org: `org:${ctx.orgId}`, requestId: ctx.requestId }, () =>
      env.SALES_REPORT.create({ id: params.runId, params }),
    );
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: "report_start_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
    await forTenant(ctx, (db) => db.query(REPORT_SQL.END, [ctx.orgId, params.runId, "failed", "The report job could not be started."])).catch(() => {});
    return false;
  }
}

export function registerReportTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Builds the company's sales report for one to three calendar years in the background: it reads every order in pages, totals revenue by month, product and customer, and saves the report. It returns at once. With a client that supports MCP Tasks it returns a task: follow it with tasks/get, and for a report longer than one year the task asks the user to confirm the size first (input_required). Without Tasks it returns a run_id to check with get_report_status, and a report longer than one year needs confirmed: true, which you may set only after the user has confirmed. Leave the years out for the latest year with orders (the usual choice).",
      inputSchema: z.object({
        from_year: z.number().int().min(2000).max(2100).optional().describe("The first calendar year, e.g. 2025. Leave out for the latest year with orders."),
        to_year: z.number().int().min(2000).max(2100).optional().describe("The last calendar year, e.g. 2026. Leave out for a one-year report."),
        confirmed: z
          .boolean()
          .optional()
          .describe("Only for clients without Tasks: true once the user has confirmed a report longer than one year. Never set it without asking the user."),
        // Step 20: a report that uses a large share of a small plan asks first (src/billing/meter.ts).
        confirmation_token: confirmationTokenInput,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: uiFor(WIDGETS.reportStatus),
    },
    async ({ from_year, to_year, confirmed }, request: ServerContext): Promise<CallToolResult> => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const tasks = clientHasTasks(request);
      const runId = crypto.randomUUID();
      // Step 20: reports longer than one year are on the paid plans.
      const yearCount = to_year !== undefined ? to_year - (from_year ?? to_year) + 1 : 1;
      const refused = planRefusal(await planFor(ctx), { reportYears: yearCount });
      if (refused) return toolError(`${refused} Nothing has started. Ask for one year${showUpgradeLinks() ? ", or ask a company admin to upgrade" : ""}.`);

      // Without Tasks there is no input_required to ask with, so a multi-year report uses
      // the plain two-call fallback: describe the size, and start only on a second call.
      if (!tasks && !confirmed && to_year !== undefined && to_year > (from_year ?? to_year)) {
        let preview: Started | null;
        try {
          preview = await forTenant(ctx, async (db) => {
            const from = from_year ?? to_year;
            if (to_year - from + 1 > MAX_YEARS) return { kind: "refused" as const, message: `A report covers at most ${MAX_YEARS} years. Ask for a shorter range.` };
            const [{ n }] = (await db.query(REPORT_SQL.COUNT_ORDERS, [ctx.orgId, from, to_year])).rows as { n: number }[];
            return { kind: "started" as const, year: from, toYear: to_year, orders: n };
          });
        } catch (error) {
          return databaseError(error);
        }
        if (preview?.kind === "refused") return toolError(preview.message);
        return {
          content: text(
            `This report covers ${preview!.year} to ${preview!.toYear}, ${preview!.orders} orders, more than one year. Nothing has started. Ask the user to confirm, then call generate_sales_report again with the same years and confirmed: true.`,
          ),
        };
      }

      let started: Started | null;
      try {
        started = await recordRun(ctx, runId, from_year, to_year);
      } catch (error) {
        return databaseError(error);
      }
      if (!started) return toolError("Your company has no orders yet, so there is nothing to report.");
      if (started.kind === "refused") return toolError(started.message);

      // Only a task can ask mid-run, so only a task run waits for confirmation.
      const confirm = tasks && started.toYear > started.year;
      const params: ReportParams = { envelope: envelopeFor(ctx), runId, year: started.year, toYear: started.toYear, confirm };
      if (!(await startWorkflow(ctx, params))) return toolError("The report job could not be started, so nothing is running. Try again in a moment.");

      const years = yearsOf({ year: started.year, to_year: started.toYear });
      if (tasks) {
        // The row was written before the instance was created, so tasks/get already
        // resolves this ID: the spec's "durably created" rule.
        return createTaskResult(runId, `Building the sales report for ${years} (${started.orders} orders).`) as unknown as CallToolResult;
      }
      return {
        content: text(`Sales report for ${years} started (run_id ${runId}). It runs in the background; call get_report_status with this run_id in a few seconds to see its progress.`),
        structuredContent: { run_id: runId, year: started.year, to_year: started.toYear, status: "running" },
      };
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts building the company's sales report for one year in the background (a durable job: it reads every order of the year in pages, totals revenue by month, product and customer, and saves the report). Returns a run_id at once. Then call get_report_status with that run_id until the status is awaiting_approval; an admin then publishes it with approve_report. Leave year out for the latest year with orders (the usual choice); a year with no orders is refused. Prefer generate_sales_report when the client supports MCP Tasks.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, e.g. 2025. Leave out for the latest year with orders."),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({ run_id: z.string(), year: z.number().int(), status: z.literal("running") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const runId = crypto.randomUUID();
      let started: Started | null;
      try {
        started = await recordRun(ctx, runId, year, year);
      } catch (error) {
        return databaseError(error);
      }
      if (!started) return toolError("Your company has no orders yet, so there is nothing to report.");
      if (started.kind === "refused") return toolError(started.message);

      // The tenant envelope goes in the params; the Workflow re-checks it at every key step.
      const params: ReportParams = { envelope: envelopeFor(ctx), runId, year: started.year };
      if (!(await startWorkflow(ctx, params))) return toolError("The report job could not be started, so nothing is running. Try again in a moment.");
      return {
        content: text(`Sales report for ${started.year} started (run_id ${runId}). It runs in the background; call get_report_status with this run_id in a few seconds to see its progress.`),
        structuredContent: { run_id: runId, year: started.year, status: "running" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Reports a sales report run of the signed-in user's company: its status (running, awaiting_confirmation, awaiting_approval, published, refused, expired, failed, cancelled), the step it is on with pages read so far, the reason if it stopped, and the report's totals once ready. Leave run_id out for your most recent report. While running, wait a few seconds between checks.",
      inputSchema: z.object({ run_id: RunId.optional() }),
      outputSchema: ReportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: uiFor(WIDGETS.reportStatus),
    },
    async ({ run_id }) => {
      let row: ReportRow | undefined;
      try {
        row = await forTenant(ctx, async (db) =>
          (run_id
            ? (await db.query(REPORT_SQL.FIND, [ctx.orgId, run_id])).rows[0]
            : (await db.query(REPORT_SQL.LATEST_FOR_USER, [ctx.orgId, ctx.userId])).rows[0]) as ReportRow | undefined,
        );
      } catch (error) {
        return databaseError(error);
      }
      // The same answer whether the run doesn't exist or belongs to another company.
      if (!row) return toolError(run_id ? "No sales report with that run_id was found in your company." : "You haven't started any sales reports yet.");
      return reportResult(row);
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Approves a finished sales report so the job publishes it. Only a company admin may approve, and only a report whose status is awaiting_approval. Confirm with the user before approving. Then call get_report_status to see it published.",
      inputSchema: z.object({ run_id: RunId }),
      outputSchema: z.object({ run_id: z.string(), sent: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ run_id }) => {
      if (ctx.role !== "admin") return toolError("Only a company admin can approve a sales report. Ask an admin of your company to approve it.");
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      let row: ReportRow | undefined;
      try {
        row = await forTenant(ctx, async (db) => (await db.query(REPORT_SQL.FIND, [ctx.orgId, run_id])).rows[0] as ReportRow | undefined);
      } catch (error) {
        return databaseError(error);
      }
      if (!row) return toolError("No sales report with that run_id was found in your company.");
      if (row.status !== "awaiting_approval") {
        return toolError(`This report can't be approved: its status is ${row.status.replace("_", " ")}. ${NEXT[row.status]}`);
      }
      try {
        const instance = await env.SALES_REPORT.get(run_id);
        const payload: ApprovalEvent = { approverId: ctx.userId, requestId: ctx.requestId };
        await instance.sendEvent({ type: APPROVAL_EVENT, payload });
      } catch (error) {
        console.error(JSON.stringify({ event: "report_approve_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
        return toolError("The approval could not be delivered to the report job. Try again in a moment.");
      }
      return {
        content: text(`Approval sent for report ${run_id}. The job re-checks that you are still an admin, then publishes it; call get_report_status in a few seconds to confirm.`),
        structuredContent: { run_id, sent: true },
      };
    },
  );
}
