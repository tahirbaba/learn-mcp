/** SalesChart: a bar chart of get_sales_summary's groups (months, products or customers). */
import { createRoot } from "react-dom/client";
import { rupees, Status, useToolResult } from "./shared";

type Summary = {
  group_by: "month" | "product" | "customer";
  year: number;
  totals: { orders: number; revenue: string; average_order_value: string };
  rows: Record<string, unknown>[];
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The bar's label: the month, product or customer name, whichever the row has. */
function labelOf(row: Record<string, unknown>, groupBy: Summary["group_by"]): string {
  const value = row[groupBy];
  if (groupBy === "month") {
    const n = Number(value);
    if (n >= 1 && n <= 12) return MONTHS[n - 1]!;
    const d = new Date(String(value));
    if (!Number.isNaN(d.getTime())) return MONTHS[d.getUTCMonth()]!;
  }
  return String(value ?? "");
}

function SalesChart() {
  const { data, error } = useToolResult<Summary>("Stockroom sales chart");
  if (!data) return <Status error={error} loading />;

  const bars = data.rows.map((r) => ({ label: labelOf(r, data.group_by), value: Number(r.revenue ?? r.spent ?? 0) }));
  const max = Math.max(1, ...bars.map((b) => b.value));
  const rowHeight = 26;
  const labelWidth = 150;
  const width = 560;
  const barArea = width - labelWidth - 110;
  const height = bars.length * rowHeight + 4;

  return (
    <div>
      <h2>Sales by {data.group_by}, {data.year}</h2>
      <p className="muted">
        {data.totals.orders} orders · {rupees(data.totals.revenue)} revenue · {rupees(data.totals.average_order_value)} per order
      </p>
      {bars.length === 0 ? (
        <p className="muted">No sales in {data.year}.</p>
      ) : (
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`Revenue by ${data.group_by} in ${data.year}`}>
          {bars.map((b, i) => {
            const y = i * rowHeight + 2;
            const w = Math.max(2, (b.value / max) * barArea);
            return (
              <g key={`${b.label}-${i}`}>
                <text x={labelWidth - 8} y={y + 16} textAnchor="end" fontSize="12" fill="var(--fg)">
                  {b.label.length > 22 ? `${b.label.slice(0, 21)}…` : b.label}
                </text>
                <rect x={labelWidth} y={y + 3} width={w} height={rowHeight - 8} rx="3" fill="var(--accent)" />
                <text x={labelWidth + w + 6} y={y + 16} fontSize="12" fill="var(--muted)">
                  {rupees(b.value)}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
