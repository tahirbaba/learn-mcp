/**
 * InventoryDashboard: opened by show_inventory_dashboard. Built only from the widget
 * library (KpiRow, BarList, DataTable); every number comes from the tool result for the
 * signed-in company. No data is fetched here.
 */
import { createRoot } from "react-dom/client";
import { BarList, DataTable, KpiRow } from "./lib";
import { money, Status, useToolResult } from "./shared";

type Dashboard = {
  currency: string;
  kpis: { products: number; low: number; out: number; stock_value: number; awaiting_approval: number; on_order: number };
  value_by_category: { category: string; value: number }[];
  reorder_first: { sku: string; name: string; on_hand: number; reorder_point: number; supplier: string | null; status: string }[];
};

function InventoryDashboard() {
  const { data, error } = useToolResult<Dashboard>("Stockroom inventory dashboard");
  if (!data) return <Status error={error} loading />;
  const k = data.kpis;
  return (
    <div>
      <h2>Inventory</h2>
      <KpiRow
        kpis={[
          { label: "Products", value: String(k.products) },
          { label: "Low stock", value: String(k.low), hint: "at or below reorder point" },
          { label: "Out of stock", value: String(k.out) },
          { label: "Stock value", value: money(k.stock_value, data.currency), hint: "at cost" },
          { label: "Awaiting approval", value: String(k.awaiting_approval), hint: "purchase orders" },
          { label: "On order", value: String(k.on_order), hint: "approved, not received" },
        ]}
      />
      <BarList title="Stock value by category" bars={data.value_by_category.map((c) => ({ label: c.category, value: c.value }))} currency={data.currency} />
      <DataTable
        title="Reorder first"
        columns={[
          { key: "sku", label: "SKU" },
          { key: "name", label: "Product" },
          { key: "on_hand", label: "On hand", numeric: true },
          { key: "reorder_point", label: "Reorder at", numeric: true },
          { key: "status", label: "Status" },
          { key: "supplier", label: "Supplier" },
        ]}
        rows={data.reorder_first}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryDashboard />);
