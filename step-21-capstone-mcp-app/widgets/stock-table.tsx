/**
 * StockTable: opened by list_stock. Shows each product's stock and status, and loads the
 * next page or the low-stock view by calling list_stock again THROUGH THE HOST, so every
 * page is re-checked for the signed-in company.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Status, textOf, useToolResult } from "./shared";

type Row = { sku: string; name: string; category: string; unit: string; on_hand: number; reorder_point: number; supplier: string | null; status: "ok" | "low" | "out" };
type Page = { products: Row[]; next_cursor: string | null };

function StockTable() {
  const { app, data, error } = useToolResult<Page>("Stockroom stock table");
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [onlyLow, setOnlyLow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (data) {
      setRows(data.products);
      setCursor(data.next_cursor);
    }
  }, [data]);

  async function load(args: { only_low: boolean; cursor?: string }, append: boolean) {
    if (!app) return;
    setBusy(true);
    setLoadError(null);
    try {
      const result = await app.callServerTool({ name: "list_stock", arguments: { ...args, limit: 20 } });
      if (result.isError) throw new Error(textOf(result));
      const page = result.structuredContent as Page;
      setRows((all) => (append ? [...all, ...page.products] : page.products));
      setCursor(page.next_cursor);
    } catch (e) {
      setLoadError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <Status error={error} loading />;
  return (
    <div>
      <div className="row">
        <h2 style={{ margin: 0 }}>Stock levels</h2>
        <label>
          <input
            type="checkbox"
            checked={onlyLow}
            onChange={(e) => {
              setOnlyLow(e.target.checked);
              void load({ only_low: e.target.checked }, false);
            }}
          />{" "}
          Only low or out
        </label>
      </div>
      {rows.length === 0 ? (
        <p className="muted">No products to show.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Product</th>
                <th className="num">On hand</th>
                <th className="num">Reorder at</th>
                <th>Status</th>
                <th>Supplier</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.sku}>
                  <td>{r.sku}</td>
                  <td>{r.name}</td>
                  <td className="num">{r.on_hand} {r.unit}</td>
                  <td className="num">{r.reorder_point}</td>
                  <td><span className={`pill pill-${r.status}`}>{r.status}</span></td>
                  <td>{r.supplier ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loadError && <p className="error" role="alert">{loadError}</p>}
      {cursor && (
        <button onClick={() => load({ only_low: onlyLow, cursor }, true)} disabled={busy}>
          {busy ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
