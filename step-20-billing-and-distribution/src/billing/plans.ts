import type { TenantContext } from "../tenant/context";
import { type Db, forBilling } from "../tenant/db";
import { BILLING_SQL } from "./queries";

/**
 * Step 20: plans and what each tool call costs.
 *
 * Usage is counted in UNITS per company per calendar month (UTC). Most tool calls cost 1.
 * The heavy ones cost more, by size, so a plan's limit tracks what the work costs us:
 *   - bulk_import_orders: 1 unit per 10 rows (each row is a queue message and a write)
 *   - generate_sales_report / start_sales_report: 25 units per year of orders read
 * get_my_plan, upgrade_plan and list_my_companies cost nothing and are never blocked, so a
 * company at its limit can always see its plan and upgrade.
 */
export type PlanId = "free" | "pro" | "business";
export type Plan = {
  plan_id: PlanId;
  name: string;
  monthly_units: number;
  max_import_rows: number;
  multi_year_reports: boolean;
  price_usd_cents: number;
  status: "active" | "canceled";
};

export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);
export const UNITS_PER_REPORT_YEAR = 25;
export const ROWS_PER_UNIT = 10;
/** An action that uses at least this share of the monthly limit asks the user first. */
export const CONFIRM_SHARE = 0.05;

/** What one tool call costs, from its name and arguments (before it runs). */
export function unitsFor(tool: string, args: Record<string, unknown>): number {
  if (FREE_TOOLS.has(tool)) return 0;
  if (tool === "bulk_import_orders" && typeof args.csv === "string") {
    const rows = args.csv.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1;
    return Math.max(1, Math.ceil(rows / ROWS_PER_UNIT));
  }
  if (tool === "generate_sales_report" || tool === "start_sales_report") {
    const from = typeof args.from_year === "number" ? args.from_year : typeof args.year === "number" ? args.year : undefined;
    const to = typeof args.to_year === "number" ? args.to_year : from;
    const years = from !== undefined && to !== undefined && to >= from ? to - from + 1 : 1;
    return years * UNITS_PER_REPORT_YEAR;
  }
  return 1;
}

/** What a heavy call needs from the plan (rows in one import, years in one report). */
export function featureNeed(tool: string, args: Record<string, unknown>): { importRows?: number; reportYears?: number } | null {
  if (tool === "bulk_import_orders" && typeof args.csv === "string") {
    return { importRows: args.csv.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1 };
  }
  if (tool === "generate_sales_report" || tool === "start_sales_report") return { reportYears: unitsFor(tool, args) / UNITS_PER_REPORT_YEAR };
  return null;
}

export async function readPlan(db: Db, orgId: string): Promise<Plan> {
  const row = (await db.query(BILLING_SQL.PLAN, [orgId])).rows[0] as Plan | undefined;
  if (!row) throw new Error("The plans table has no free plan: run the billing migration.");
  return row;
}

/** The company's current plan, from the shared database (billing data, src/tenant/db.ts). */
export function planFor(ctx: Pick<TenantContext, "orgId" | "requestId">): Promise<Plan> {
  return forBilling(ctx.orgId, ctx.requestId, (db) => readPlan(db, ctx.orgId));
}

/** The first moment of next month (UTC), when usage resets. */
export function nextReset(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export const monthOf = (now = new Date()) => now.toISOString().slice(0, 7);

/**
 * What the plan includes beyond its units: how many rows one import may have, and whether
 * a report may cover more than one year. Returns the reason it doesn't, or null. Checked
 * when the work starts AND again when it runs (consumer and Workflow), so work queued on a
 * plan the company has since cancelled stops instead of finishing.
 */
export function planRefusal(plan: Plan, need: { importRows?: number; reportYears?: number }): string | null {
  if (need.importRows !== undefined && need.importRows > plan.max_import_rows) {
    return `The ${plan.name} plan imports at most ${plan.max_import_rows} rows at a time, and this import has ${need.importRows}.`;
  }
  if (need.reportYears !== undefined && need.reportYears > 1 && !plan.multi_year_reports) {
    return `The ${plan.name} plan includes one-year reports only, and this report covers ${need.reportYears} years.`;
  }
  return null;
}
