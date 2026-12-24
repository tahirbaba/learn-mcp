import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { planFor, planRefusal } from "../billing/plans";
import { bookkeepingContext } from "../imports/consumer";
import { resolveTenant, type TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../tenant/db";
import type { TenantEnvelope } from "../tenant/keys";
import { REPORT_SQL } from "./queries";

/**
 * The generate_sales_report Workflow (step 13, made into an MCP task in step 14): one job,
 * as named steps.
 *
 *   check starter → count orders → [step 14: ask to confirm → wait for confirmation →
 *   check confirmation] → read page 1..N → compute totals → save report
 *   → wait for approval (up to 7 days, no CPU while waiting) → publish
 *
 * Step 14: a report longer than one year (params.confirm) first waits for the user who
 * started it to confirm its size, answered through tasks/update. The answer must come from
 * that same user, who must still be a member when it arrives; otherwise the run is
 * cancelled with the reason. Each page step records pages done and pages in all, so
 * tasks/get reports real progress. tasks/cancel terminates the instance (see tasks.ts).
 *
 * Durable execution: each step.do's result is saved. If the Worker restarts or is
 * redeployed mid-run, finished steps are NOT run again; their saved results are used.
 * So every step is idempotent (safe to run twice) and named with a fixed name (page
 * numbers come from the saved count, never from the clock). Results stay small: a page
 * step returns its totals, never raw rows.
 *
 * Authority at run time: the run starts long after the user asked, and publishes maybe
 * days later. So the starter's membership is re-checked at the start, and right before
 * publishing both the approver (still an admin?) and the starter (still a member?) are
 * re-checked in D1. If either lost the right, the run ends as refused with the reason.
 */

/** toYear and confirm are step 14's: a start_sales_report run covers one year and never asks. */
export type ReportParams = { envelope: TenantEnvelope; runId: string; year: number; toYear?: number; confirm?: boolean };
export type ApprovalEvent = { approverId: string; requestId: string };
/** Step 14: the user's answer to "build this large report?", sent by tasks/update. */
export type ConfirmEvent = { userId: string; accept: boolean; requestId: string };

export const APPROVAL_EVENT = "approve";
export const APPROVAL_TIMEOUT = "7 days";
export const CONFIRM_EVENT = "confirm";
export const CONFIRM_TIMEOUT = "1 day";
export const PAGE_SIZE = 100;
const TOP = 5;

type Totals = Record<string, { revenue: number; count: number }>;
type PageResult = { lastId: string | null; orders: number; byMonth: Totals; byProduct: Totals; byCustomer: Totals };
export type SalesReport = {
  year: number;
  orders: number;
  revenue: number;
  by_month: { month: string; revenue: number; orders: number }[];
  top_products: { product: string; revenue: number; units: number }[];
  top_customers: { customer: string; revenue: number; orders: number }[];
};

/** Retries for steps that talk to Neon: a timeout or dropped connection is retried. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

const round = (n: number) => Math.round(n * 100) / 100;

function add(into: Totals, rows: { key: string; revenue: number; orders?: number; units?: number }[]) {
  for (const r of rows) {
    const t = (into[r.key] ??= { revenue: 0, count: 0 });
    t.revenue += Number(r.revenue);
    t.count += Number(r.orders ?? r.units ?? 0);
  }
}

/** Merges the pages' totals into the report. Pure, so it can't fail halfway. */
export function buildReport(year: number, pages: PageResult[]): SalesReport {
  const month: Totals = {};
  const product: Totals = {};
  const customer: Totals = {};
  for (const p of pages) {
    for (const [into, from] of [[month, p.byMonth], [product, p.byProduct], [customer, p.byCustomer]] as const) {
      for (const [key, t] of Object.entries(from)) {
        const sum = (into[key] ??= { revenue: 0, count: 0 });
        sum.revenue += t.revenue;
        sum.count += t.count;
      }
    }
  }
  const top = (t: Totals) => Object.entries(t).sort((a, b) => b[1].revenue - a[1].revenue).slice(0, TOP);
  return {
    year,
    orders: pages.reduce((n, p) => n + p.orders, 0),
    revenue: round(Object.values(month).reduce((n, t) => n + t.revenue, 0)),
    by_month: Object.entries(month)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([m, t]) => ({ month: m, revenue: round(t.revenue), orders: t.count })),
    top_products: top(product).map(([p, t]) => ({ product: p, revenue: round(t.revenue), units: t.count })),
    top_customers: top(customer).map(([c, t]) => ({ customer: c, revenue: round(t.revenue), orders: t.count })),
  };
}

async function readPage(db: Db, orgId: string, year: number, toYear: number, cursor: string): Promise<PageResult> {
  const args = [orgId, year, cursor, PAGE_SIZE, toYear];
  const [head] = (await db.query(REPORT_SQL.PAGE_CURSOR, args)).rows as { last_id: string | null; orders: number }[];
  const byMonth: Totals = {};
  const byProduct: Totals = {};
  const byCustomer: Totals = {};
  add(byMonth, (await db.query(REPORT_SQL.PAGE_BY_MONTH, args)).rows as { key: string; revenue: number; orders: number }[]);
  add(byProduct, (await db.query(REPORT_SQL.PAGE_BY_PRODUCT, args)).rows as { key: string; revenue: number; units: number }[]);
  add(byCustomer, (await db.query(REPORT_SQL.PAGE_BY_CUSTOMER, args)).rows as { key: string; revenue: number; orders: number }[]);
  return { lastId: head?.last_id ?? null, orders: head?.orders ?? 0, byMonth, byProduct, byCustomer };
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep) {
    const { envelope, runId, year } = event.payload;
    const toYear = event.payload.toYear ?? year;
    const orgId = envelope.orgId;

    /** Marks the run as ended (refused, expired, failed or cancelled), using only the company's own row. */
    const end = (status: "refused" | "expired" | "failed" | "cancelled", reason: string) =>
      step.do(`end run: ${status}`, DB_STEP, async () => {
        const books = await bookkeepingContext(envelope);
        if (books) await forTenant(books, (db) => db.query(REPORT_SQL.END, [orgId, runId, status, reason.slice(0, 300)]));
        console.log(JSON.stringify({ event: "report_ended", org: `org:${orgId}`, runId, status, requestId: envelope.requestId }));
        return { status, reason };
      });

    // 1. Is the person who asked still in the company? Re-checked in D1, not trusted from the request.
    const starter = await step.do("check starter", DB_STEP, async () => {
      const ctx = await resolveTenant({ sub: envelope.userId, org_id: orgId, azp: "workflow" });
      return ctx ? { tier: ctx.tier, database: ctx.database } : null;
    });
    if (!starter) return end("refused", "Stopped: the user who asked for this report is no longer a member of the company.");
    // Step 20: the company's plan, checked when the run starts and again before it saves,
    // so a report queued on a plan cancelled since stops instead of finishing.
    const planCheck = (label: string) =>
      step.do(label, DB_STEP, async () => planRefusal(await planFor({ orgId, requestId: envelope.requestId }), { reportYears: toYear - year + 1 }));
    const planStop = await planCheck("check plan");
    if (planStop) return end("refused", `Stopped: ${planStop} The company's plan changed after this report was asked for.`);
    const tenant: Pick<TenantContext, "orgId" | "tier" | "database"> & { requestId: string } = { orgId, ...starter, requestId: envelope.requestId };

    try {
      // 2. How many pages? The count is saved, so the page step names below never change.
      const total = await step.do("count orders", DB_STEP, () =>
        forTenant(tenant, async (db) => {
          await db.query(REPORT_SQL.SET_STEP, [orgId, runId, "counting orders"]);
          const [{ n }] = (await db.query(REPORT_SQL.COUNT_ORDERS, [orgId, year, toYear])).rows as { n: number }[];
          return n;
        }),
      );
      const pageCount = Math.ceil(total / PAGE_SIZE);

      // Step 14: a report longer than a year waits for the user to confirm its size. The
      // task shows input_required with an elicitation form until tasks/update answers.
      if (event.payload.confirm) {
        await step.do("ask for confirmation", DB_STEP, () =>
          forTenant(tenant, (db) => db.query(REPORT_SQL.AWAIT_CONFIRMATION, [orgId, runId, total])).then(() => true),
        );
        let answer: ConfirmEvent;
        try {
          answer = (await step.waitForEvent<ConfirmEvent>("wait for confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT })).payload;
        } catch {
          return end("cancelled", `Cancelled: nobody confirmed the report within ${CONFIRM_TIMEOUT}.`);
        }
        // Authority at run time: the answer must be the starter's own, and the starter must
        // STILL be a member now, maybe hours after starting. Checked in D1, in a step.
        const verdict = await step.do("check confirmation", DB_STEP, async () => {
          if (answer.userId !== envelope.userId) return "Cancelled: the confirmation did not come from the person who started the report.";
          const now = await resolveTenant({ sub: envelope.userId, org_id: orgId, azp: "workflow" });
          if (!now) return "Cancelled: the person who started the report is no longer a member of the company.";
          if (!answer.accept) return "Cancelled: you chose not to build this report.";
          await forTenant(tenant, (db) => db.query(REPORT_SQL.CONFIRMED, [orgId, runId]));
          return null;
        });
        if (verdict) return end("cancelled", verdict);
      }

      // 3. Read the year in pages. Each step reads after the previous page's last order_id
      //    (a saved result), so a retried page reads exactly the same orders.
      const pages: PageResult[] = [];
      let cursor = "0";
      for (let n = 1; n <= pageCount; n++) {
        const page = await step.do(`read orders page ${n}`, DB_STEP, () =>
          forTenant(tenant, async (db) => {
            await db.query(REPORT_SQL.SET_PROGRESS, [orgId, runId, `reading orders (page ${n} of ${pageCount})`, n - 1, pageCount]);
            const result = await readPage(db, orgId, year, toYear, cursor);
            await db.query(REPORT_SQL.SET_PROGRESS, [orgId, runId, `read page ${n} of ${pageCount}`, n, pageCount]);
            return result;
          }),
        );
        pages.push(page);
        if (!page.lastId) break;
        cursor = page.lastId;
      }

      // 4. Compute the totals (pure) and 5. save the report, keyed by the run.
      const report = await step.do("compute totals", async () => buildReport(year, pages));
      const planStopBeforeSave = await planCheck("check plan before saving");
      if (planStopBeforeSave) return end("refused", `Stopped: ${planStopBeforeSave} The company's plan changed while this report was running.`);
      await step.do("save report", DB_STEP, () =>
        forTenant(tenant, (db) => db.query(REPORT_SQL.SAVE_REPORT, [orgId, runId, JSON.stringify(report)])).then(() => true),
      );
    } catch (error) {
      // A step ran out of retries. Record it so get_report_status can say what to do next.
      await end("failed", "The report could not be finished because the sales database did not answer. Start a new report.");
      throw error;
    }

    // 6. Wait for an admin's approval. The instance sleeps here, using no CPU, until
    //    approve_report sends the event or the timeout ends the wait.
    let approval: ApprovalEvent;
    try {
      const received = await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = received.payload;
    } catch {
      return end("expired", `Nobody approved the report within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.`);
    }

    // 7. Publish, but only if both people still have the right NOW.
    return step.do("publish", DB_STEP, async () => {
      const approver = await resolveTenant({ sub: approval.approverId, org_id: orgId, azp: "workflow" });
      const stillMember = await resolveTenant({ sub: envelope.userId, org_id: orgId, azp: "workflow" });
      let refused: string | null = null;
      if (!approver || approver.role !== "admin") refused = "Not published: the person who approved is no longer an admin of the company.";
      else if (!stillMember) refused = "Not published: the person who asked for the report is no longer a member of the company.";
      if (refused || !approver) {
        const books = await bookkeepingContext(envelope);
        if (books) await forTenant(books, (db) => db.query(REPORT_SQL.END, [orgId, runId, "refused", refused]));
        return { status: "refused" as const, reason: refused };
      }
      await forTenant(approver, (db) => db.query(REPORT_SQL.PUBLISH, [orgId, runId, approval.approverId]));
      console.log(JSON.stringify({ event: "report_published", org: `org:${orgId}`, runId, requestId: approval.requestId }));
      return { status: "published" as const };
    });
  }
}
