/**
 * Step 19: SalesDashboard. One widget for every dashboard intent: show_sales_dashboard
 * picks the panels for the user's focus (overview, products, customers, regions,
 * attention) and fills them with the company's live data; this widget only lays out the
 * panels it is given, in order, with the widget library.
 */
import { createRoot } from "react-dom/client";
import { BarList, type Bar, type Column, DataTable, type Kpi, KpiRow } from "./lib";
import { Status, useToolResult } from "./shared";

type Panel =
  | { kind: "kpis"; kpis: Kpi[] }
  | { kind: "bars"; title: string; bars: Bar[] }
  | { kind: "table"; title: string; columns: Column[]; rows: Record<string, unknown>[] };
type Dashboard = { title: string; subtitle: string; panels: Panel[] };

function SalesDashboard() {
  const { data, error } = useToolResult<Dashboard>("Stockroom sales dashboard");
  if (!data) return <Status error={error} loading />;
  return (
    <div>
      <h2>{data.title}</h2>
      <p className="muted">{data.subtitle}</p>
      {data.panels.map((p, i) => {
        if (p.kind === "kpis") return <KpiRow key={i} kpis={p.kpis} />;
        if (p.kind === "bars") return <BarList key={i} title={p.title} bars={p.bars} />;
        return <DataTable key={i} title={p.title} columns={p.columns} rows={p.rows} />;
      })}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesDashboard />);
