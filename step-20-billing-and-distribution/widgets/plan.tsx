/**
 * Step 20: PlanUsage. Shows get_my_plan's result: the plan, this month's usage as a bar,
 * and what each plan includes. It has NO checkout or payment inside it: upgrading is a
 * request in the chat, and payment happens on Stripe's own page, outside the chat.
 */
import { createRoot } from "react-dom/client";
import { DataTable, KpiRow } from "./lib";
import { Status, useToolResult } from "./shared";

type Plan = {
  plan: string;
  status: string;
  used: number;
  limit: number;
  remaining: number;
  resets_at: string;
  plans: { name: string; price: string; monthly_units: number; max_import_rows: number; multi_year_reports: boolean }[];
  can_upgrade: boolean;
};

function PlanUsage() {
  const { data, error } = useToolResult<Plan>("Stockroom plan and usage");
  if (!data) return <Status error={error} loading />;
  const share = Math.min(100, Math.round((data.used / Math.max(1, data.limit)) * 100));
  return (
    <div>
      <h2>{data.plan} plan{data.status === "canceled" ? " (subscription cancelled)" : ""}</h2>
      <p className="muted">This month's usage. Resets {data.resets_at.slice(0, 10)}.</p>
      <KpiRow
        kpis={[
          { label: "Used", value: data.used.toLocaleString() },
          { label: "Left", value: data.remaining.toLocaleString() },
          { label: "Monthly limit", value: data.limit.toLocaleString() },
        ]}
      />
      <div className="bar" aria-label={`${share}% of the monthly limit used`}>
        <div style={{ width: `${share}%`, background: share >= 90 ? "var(--danger)" : undefined }} />
      </div>
      <DataTable
        title="Plans"
        columns={[
          { key: "name", label: "Plan" },
          { key: "price", label: "Price" },
          { key: "monthly_units", label: "Units a month", numeric: true },
          { key: "max_import_rows", label: "Rows per import", numeric: true },
          { key: "reports", label: "Reports" },
        ]}
        rows={data.plans.map((p) => ({ ...p, reports: p.multi_year_reports ? "multi-year" : "one-year" }))}
      />
      {data.can_upgrade ? <p className="muted">To upgrade, ask in the chat: "upgrade to Pro".</p> : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsage />);
