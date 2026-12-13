import { z } from "zod";
import { APPROVAL_TIMEOUT, type SalesReport } from "./workflow";

/**
 * How a sales report run looks to a client. One place, because three readers show it:
 * get_report_status (step 13's fallback tool), and in step 14 tasks/get (the finished
 * task's result) and the TaskStatus widget (which renders the same structured content).
 */

export type ReportStatus =
  | "running"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

export type ReportRow = {
  run_id: string;
  created_by: string;
  year: number;
  to_year: number;
  status: ReportStatus;
  current_step: string;
  report: SalesReport | null;
  approved: boolean;
  refused_reason: string | null;
  order_count: number | null;
  pages_done: number;
  pages_total: number | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export const STATUSES = [
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const satisfies readonly ReportStatus[];

/** The structured content of a report status, the same in the fallback tool and in a finished task. */
export const ReportStatusOutput = z.object({
  run_id: z.string(),
  year: z.number().int(),
  to_year: z.number().int(),
  status: z.enum(STATUSES),
  current_step: z.string(),
  progress: z.object({ pages_done: z.number().int(), pages_total: z.number().int().nullable() }),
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
export type ReportStatusOutput = z.infer<typeof ReportStatusOutput>;

export const NEXT: Record<ReportStatus, string> = {
  running: "Still working. Wait a few seconds, then check again.",
  awaiting_confirmation: "Waiting for the user who started it to confirm the report's size.",
  awaiting_approval: `The report is ready and waits for an admin to call approve_report (up to ${APPROVAL_TIMEOUT}).`,
  published: "Published. Nothing more to do.",
  refused: "Stopped. Start a new report if it is still needed.",
  expired: "Expired without approval. Start a new report.",
  failed: "Failed. Start a new report.",
  cancelled: "Cancelled. Start a new report if it is still needed.",
};

const money = (n: number) => `Rs ${Math.round(n).toLocaleString("en-US")}`;

export const yearsOf = (row: Pick<ReportRow, "year" | "to_year">) =>
  row.to_year === row.year ? `${row.year}` : `${row.year} to ${row.to_year}`;

export function describeReport(row: ReportRow): string {
  const progress = row.status === "running" && row.pages_total ? ` ${row.pages_done} of ${row.pages_total} pages read.` : "";
  const lines = [`Sales report ${row.run_id} for ${yearsOf(row)}: ${row.status.replace("_", " ")} (step: ${row.current_step}).${progress}`];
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

/** A run's status as a tool result: a short text for the model, and the structured content. */
export function reportResult(row: ReportRow) {
  const r = row.report;
  const structuredContent: ReportStatusOutput = {
    run_id: row.run_id,
    year: row.year,
    to_year: row.to_year,
    status: row.status,
    current_step: row.current_step,
    progress: { pages_done: row.pages_done, pages_total: row.pages_total },
    finished: !["running", "awaiting_confirmation", "awaiting_approval"].includes(row.status),
    reason: row.refused_reason,
    report: r ? { orders: r.orders, revenue: r.revenue, by_month: r.by_month, top_products: r.top_products, top_customers: r.top_customers } : null,
    next_step: NEXT[row.status],
  };
  return { content: [{ type: "text" as const, text: describeReport(row) }], structuredContent };
}
