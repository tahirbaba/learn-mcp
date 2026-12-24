/** SalesChart: a bar chart of get_sales_summary's groups (months, products or customers). Step 19: drawn with the library's BarList. */
import { createRoot } from "react-dom/client";
import { BarList } from "./lib";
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
  return (
    <div>
      <h2>Sales by {data.group_by}, {data.year}</h2>
      <p className="muted">
        {data.totals.orders} orders · {rupees(data.totals.revenue)} revenue · {rupees(data.totals.average_order_value)} per order
      </p>
      {bars.length === 0 ? <p className="muted">No sales in {data.year}.</p> : <BarList bars={bars} />}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
