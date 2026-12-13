import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteLimit } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant, safeError, toolError } from "../tenant/db";
import { envelopeFor } from "../tenant/keys";
import { REPORT_SQL } from "./queries";
import { APPROVAL_EVENT, APPROVAL_TIMEOUT, type ApprovalEvent, type ReportParams, type SalesReport } from "./workflow";

/**
 * Step 13: three tools drive the sales-report Workflow. start_sales_report starts a run
 * and answers at once with its run_id; get_report_status shows the current step and,
 * when ready, the report; approve_report (admins only) sends the approval event that the
 * Workflow's last step waits for. Every lookup is by (the caller's company, run_id), so
 * another company's run_id finds nothing.
 */

const text = (t: string) => [{ type: "text" as const, text: t }];

type ReportRow = {
  run_id: string;
  created_by: string;
  year: number;
  status: "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";
  current_step: string;
  report: SalesReport | null;
  approved: boolean;
  refused_reason: string | null;
};

const Status = z.object({
  run_id: z.string(),
  year: z.number().int(),
  status: z.enum(["running", "awaiting_approval", "published", "refused", "expired", "failed"]),
  current_step: z.string(),
  finished: z.boolean(),
  reason: z.string().nullable(),
  report: z
    .object({
      orders: z.number().int(),
      revenue: z.number(),
      by_month: z.array(z.object({ month: z.string(), revenue: z.number(), orders: z.number().int() })),
      top_products: z.array(z.object({ product: z.string(), revenue: z.number(), units: z.number().int() })),
      top_customers: z.array(z.object({ customer: z.string(), revenue: z.number(), orders: z.number().int() })),
    })
    .nullable(),
  next_step: z.string(),
});

const NEXT: Record<ReportRow["status"], string> = {
  running: "Still working. Wait a few seconds, then check again.",
  awaiting_approval: `The report is ready and waits for an admin to call approve_report (up to ${APPROVAL_TIMEOUT}).`,
  published: "Published. Nothing more to do.",
  refused: "Stopped. Start a new report with start_sales_report if it is still needed.",
  expired: "Expired without approval. Start a new report with start_sales_report.",
  failed: "Failed. Start a new report with start_sales_report.",
};

const money = (n: number) => `Rs ${Math.round(n).toLocaleString("en-US")}`;

function describe(row: ReportRow): string {
  const head = `Sales report ${row.run_id} for ${row.year}: ${row.status.replace("_", " ")} (step: ${row.current_step}).`;
  const lines = [head];
  if (row.refused_reason) lines.push(row.refused_reason);
  const r = row.report;
  if (r) {
    lines.push(`${r.orders} orders, revenue ${money(r.revenue)}.`);
    lines.push(`Top products: ${r.top_products.slice(0, 3).map((p) => `${p.product} (${money(p.revenue)})`).join(", ")}.`);
    lines.push(`Top customers: ${r.top_customers.slice(0, 3).map((c) => `${c.customer} (${money(c.revenue)})`).join(", ")}.`);
  }
  lines.push(NEXT[row.status]);
  return lines.join("\n");
}

const RunId = z.uuid().describe("The run_id that start_sales_report returned.");

export function registerReportTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts building the company's sales report for one year in the background (a durable job: it reads every order of the year in pages, totals revenue by month, product and customer, and saves the report). Returns a run_id at once. Then call get_report_status with that run_id until the status is awaiting_approval; an admin then publishes it with approve_report. Leave year out for the latest year with orders (the usual choice); a year with no orders is refused.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, e.g. 2025. Leave out for the latest year with orders."),
      }),
      outputSchema: z.object({ run_id: z.string(), year: z.number().int(), status: z.literal("running") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const runId = crypto.randomUUID();
      let started: { year: number } | { emptyYear: number; latest: number | null } | null;
      try {
        started = await forTenant(ctx, async (db) => {
          const latest = (await db.query(REPORT_SQL.LATEST_YEAR, [ctx.orgId])).rows[0]?.y as number | null;
          const y = year ?? latest;
          if (!y) return null;
          // An empty year would only build (and ask an admin to publish) an empty report.
          const [{ n }] = (await db.query(REPORT_SQL.COUNT_ORDERS, [ctx.orgId, y])).rows as { n: number }[];
          if (n === 0) return { emptyYear: y, latest };
          await db.query(REPORT_SQL.CREATE, [ctx.orgId, runId, ctx.userId, y]);
          return { year: y };
        });
      } catch (error) {
        return databaseError(error);
      }
      if (!started) return toolError("Your company has no orders yet, so there is nothing to report.");
      if ("emptyYear" in started) {
        return toolError(
          `Your company has no orders in ${started.emptyYear}, so no report was started. ${started.latest ? `The latest year with orders is ${started.latest}: start the report for ${started.latest}, or leave year out.` : ""}`.trim(),
        );
      }
      const reportYear = started.year;

      // The tenant envelope goes in the params; the Workflow re-checks it at every key step.
      const params: ReportParams = { envelope: envelopeFor(ctx), runId, year: reportYear };
      try {
        await env.SALES_REPORT.create({ id: runId, params });
      } catch (error) {
        console.error(JSON.stringify({ event: "report_start_failed", org: `org:${ctx.orgId}`, error: safeError(error) }));
        await forTenant(ctx, (db) => db.query(REPORT_SQL.END, [ctx.orgId, runId, "failed", "The report job could not be started."])).catch(() => {});
        return toolError("The report job could not be started, so nothing is running. Try again in a moment.");
      }
      return {
        content: text(`Sales report for ${reportYear} started (run_id ${runId}). It runs in the background; call get_report_status with this run_id in a few seconds to see its progress.`),
        structuredContent: { run_id: runId, year: reportYear, status: "running" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Reports a sales report run of the signed-in user's company: its status (running, awaiting_approval, published, refused, expired, failed), the step it is on, the reason if it stopped, and the report's totals once ready. Leave run_id out for your most recent report. While running, wait a few seconds between checks.",
      inputSchema: z.object({ run_id: RunId.optional() }),
      outputSchema: Status,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
      const r = row.report;
      return {
        content: text(describe(row)),
        structuredContent: {
          run_id: row.run_id,
          year: row.year,
          status: row.status,
          current_step: row.current_step,
          finished: !["running", "awaiting_approval"].includes(row.status),
          reason: row.refused_reason,
          report: r ? { orders: r.orders, revenue: r.revenue, by_month: r.by_month, top_products: r.top_products, top_customers: r.top_customers } : null,
          next_step: NEXT[row.status],
        },
      };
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
