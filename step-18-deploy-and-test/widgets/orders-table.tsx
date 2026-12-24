/** OrdersTable: shows a list_orders page, and loads the next page through the host. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, Status, textOf, useToolResult } from "./shared";

type Order = { order_ref: string; order_date: string; customer: string; city: string; lines: number; total: string };
type Page = {
  orders: Order[];
  next_cursor: string | null;
  summary: { matching_orders: number; matching_revenue: string; first_order_date: string | null; last_order_date: string | null };
};

function OrdersTable() {
  const { app, data, error } = useToolResult<Page>("Stockroom orders table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [args, setArgs] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // The filters the model used, so "Load more" asks for the next page of the SAME list.
  useEffect(() => {
    if (app) app.ontoolinput = (input) => setArgs((input.arguments ?? {}) as Record<string, unknown>);
  }, [app]);
  useEffect(() => {
    if (data) {
      setOrders(data.orders);
      setCursor(data.next_cursor);
    }
  }, [data]);

  async function loadMore() {
    if (!app || !cursor) return;
    setBusy(true);
    setMoreError(null);
    try {
      // Through the host to /mcp: the server checks the token and company again.
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...args, cursor } });
      if (result.isError) throw new Error(textOf(result));
      const page = result.structuredContent as Page;
      setOrders((previous) => [...previous, ...page.orders]);
      setCursor(page.next_cursor);
    } catch (e) {
      setMoreError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <Status error={error} loading />;
  const s = data.summary;
  return (
    <div>
      <h2>Orders</h2>
      <p className="muted">
        {s.matching_orders} matching orders, {rupees(s.matching_revenue)} in total
        {s.first_order_date ? ` (${s.first_order_date} to ${s.last_order_date})` : ""}. Showing {orders.length}.
      </p>
      <Status error={error} loading={false} />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Order</th>
              <th>Customer</th>
              <th>City</th>
              <th className="num">Lines</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_ref}>
                <td>{o.order_date}</td>
                <td>{o.order_ref}</td>
                <td>{o.customer}</td>
                <td>{o.city}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{rupees(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {moreError && <p className="error">{moreError}</p>}
      {cursor && (
        <div className="row" style={{ marginTop: 8 }}>
          <button onClick={loadMore} disabled={busy}>{busy ? "Loading…" : "Load more"}</button>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
