/**
 * TaskStatus (step 14): a sales report job's progress, then the finished report.
 *
 * It opens with the result of generate_sales_report or get_report_status. While the job is
 * still working it asks the server again every few seconds through the host
 * (callServerTool → get_report_status, re-checked for the signed-in company like any call),
 * so the bar moves page by page. Standard MCP Apps APIs only, so it works in Claude and
 * ChatGPT; a host that supports Tasks shows the finished task's result here too.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, Status, textOf, useToolResult } from "./shared";

type Report = {
  orders: number;
  revenue: number;
  by_month: { month: string; revenue: number; orders: number }[];
  top_products: { product: string; revenue: number; units: number }[];
  top_customers: { customer: string; revenue: number; orders: number }[];
};
type ReportStatus = {
  run_id: string;
  year: number;
  to_year?: number;
  status: string;
  current_step?: string;
  progress?: { pages_done: number; pages_total: number | null };
  finished?: boolean;
  reason?: string | null;
  report?: Report | null;
  next_step?: string;
};

/** Statuses in which the job is still moving on its own, so polling is worth it. */
const MOVING = new Set(["running"]);
const POLL_MS = 3000;

function TaskStatus() {
  const { app, data, error } = useToolResult<ReportStatus>("Stockroom report status");
  const [latest, setLatest] = useState<ReportStatus | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const shown = latest ?? data;

  useEffect(() => {
    if (!app || !shown?.run_id || !MOVING.has(shown.status)) return;
    const timer = setTimeout(async () => {
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { run_id: shown.run_id } });
        if (result.isError) setPollError(textOf(result));
        else setLatest(result.structuredContent as ReportStatus);
      } catch (e) {
        setPollError(e instanceof Error ? e.message : String(e));
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, shown]);

  if (!shown) return <Status error={error} loading />;
  const years = shown.to_year && shown.to_year !== shown.year ? `${shown.year} to ${shown.to_year}` : `${shown.year}`;
  const done = shown.progress?.pages_done ?? 0;
  const total = shown.progress?.pages_total ?? 0;
  const percent = shown.report ? 100 : total > 0 ? Math.round((done / total) * 100) : 0;
  const r = shown.report;

  return (
    <div>
      <h2>Sales report, {years}</h2>
      <p className="muted">
        {shown.status.replace(/_/g, " ")}
        {shown.current_step ? ` · ${shown.current_step}` : ""}
      </p>
      <div className="bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div style={{ width: `${percent}%` }} />
      </div>
      <p className="muted">{r ? "Report ready." : total > 0 ? `${done} of ${total} pages read (${percent}%).` : "Starting…"}</p>
      {shown.reason && <p className="error">{shown.reason}</p>}
      {pollError && <p className="error">{pollError}</p>}
      {r && (
        <>
          <p>
            <strong>{r.orders}</strong> orders · <strong>{rupees(r.revenue)}</strong> revenue
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Top product</th>
                  <th className="num">Revenue</th>
                  <th>Top customer</th>
                  <th className="num">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {r.top_products.map((p, i) => (
                  <tr key={p.product}>
                    <td>{p.product}</td>
                    <td className="num">{rupees(p.revenue)}</td>
                    <td>{r.top_customers[i]?.customer ?? ""}</td>
                    <td className="num">{r.top_customers[i] ? rupees(r.top_customers[i].revenue) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {shown.next_step && <p className="muted" style={{ marginTop: 8 }}>{shown.next_step}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
