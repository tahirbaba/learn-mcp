/**
 * OrderForm: opened by open_order_form with the company's customers and products. On
 * submit it calls create_order THROUGH THE HOST (app.callServerTool), so the order is saved
 * by the same tool, the same checks and the same transaction as when the model calls it.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, Status, textOf, useToolResult } from "./shared";

type FormData = {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; list_price: string }[];
};
type Line = { product: string; quantity: number };
type Created = { order_ref: string; customer: string; total: string };

function OrderForm() {
  const { app, data, error } = useToolResult<FormData>("Stockroom order form");
  const [email, setEmail] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  useEffect(() => {
    if (data?.customers[0] && !email) setEmail(data.customers[0].email);
  }, [data, email]);

  if (!data) return <Status error={error} loading />;
  const price = (name: string) => Number(data.products.find((p) => p.name === name)?.list_price ?? 0);
  const total = lines.reduce((sum, l) => sum + price(l.product) * l.quantity, 0);
  const ready = email !== "" && lines.every((l) => l.product !== "" && l.quantity >= 1) && new Set(lines.map((l) => l.product)).size === lines.length;
  const setLine = (i: number, change: Partial<Line>) => setLines((all) => all.map((l, k) => (k === i ? { ...l, ...change } : l)));

  async function submit() {
    if (!app || !ready) return;
    setBusy(true);
    setSaveError(null);
    try {
      const result = await app.callServerTool({ name: "create_order", arguments: { customer_email: email, items: lines } });
      if (result.isError) throw new Error(textOf(result));
      const order = result.structuredContent as Created;
      setCreated(order);
      // Tell the model quietly, so a later question ("what did I just order?") has the answer.
      await app
        .updateModelContext({ content: [{ type: "text", text: `The user created order ${order.order_ref} for ${order.customer}, total Rs ${order.total}, in the order form.` }] })
        .catch(() => {});
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div>
        <h2 className="ok">Order {created.order_ref} saved</h2>
        <p className="muted">{created.customer}, total {rupees(created.total)}.</p>
        <button
          onClick={() => {
            setCreated(null);
            setLines([{ product: "", quantity: 1 }]);
          }}
        >
          New order
        </button>
      </div>
    );
  }

  return (
    <div>
      <h2>New order</h2>
      <div className="row">
        <label htmlFor="customer">Customer</label>
        <select id="customer" value={email} onChange={(e) => setEmail(e.target.value)}>
          {data.customers.map((c) => (
            <option key={c.email} value={c.email}>{c.name} ({c.city})</option>
          ))}
        </select>
      </div>
      {lines.map((line, i) => (
        <div className="row" key={i}>
          <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(e) => setLine(i, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {data.products.map((p) => (
              <option key={p.name} value={p.name}>{p.name} ({rupees(p.list_price)})</option>
            ))}
          </select>
          <input
            aria-label={`Quantity ${i + 1}`}
            type="number"
            min={1}
            max={10000}
            value={line.quantity}
            onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(10000, Number(e.target.value) || 1)) })}
            style={{ width: 80 }}
          />
          {lines.length > 1 && <button onClick={() => setLines((all) => all.filter((_, k) => k !== i))}>Remove</button>}
        </div>
      ))}
      <div className="row">
        {lines.length < 20 && <button onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])}>Add a line</button>}
        <span className="muted">Total at list price: {rupees(total)}</span>
      </div>
      {saveError && <p className="error" role="alert">{saveError}</p>}
      <button className="primary" onClick={submit} disabled={!ready || busy}>{busy ? "Saving…" : "Create order"}</button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
