/**
 * ReorderForm: opened by open_reorder_form with the products to reorder. The user changes
 * quantities, untick products, and submits: one create_purchase_order call per supplier,
 * THROUGH THE HOST, so each order goes through the same tool, checks and transaction as
 * when the model calls it.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, Status, textOf, useToolResult } from "./shared";

type Suggestion = { sku: string; name: string; on_hand: number; reorder_point: number; suggested_qty: number; unit: string; unit_cost: number; supplier: string | null };
type FormData = { currency: string; approval_threshold: number; suggestions: Suggestion[] };
type Pick = { qty: number; on: boolean };
type Created = { po_ref: string; supplier: string; status: string; total: number };

function ReorderForm() {
  const { app, data, error } = useToolResult<FormData>("Stockroom reorder form");
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created[]>([]);

  useEffect(() => {
    if (data) setPicks(Object.fromEntries(data.suggestions.map((s) => [s.sku, { qty: s.suggested_qty, on: s.supplier !== null }])));
  }, [data]);

  if (!data) return <Status error={error} loading />;
  if (data.suggestions.length === 0) return <p className="ok">Nothing to reorder: every product is above its reorder point or already on order.</p>;

  const bySupplier = new Map<string, Suggestion[]>();
  for (const s of data.suggestions) {
    const key = s.supplier ?? "";
    bySupplier.set(key, [...(bySupplier.get(key) ?? []), s]);
  }
  const totalFor = (items: Suggestion[]) => items.reduce((sum, s) => sum + (picks[s.sku]?.on ? (picks[s.sku]?.qty ?? 0) * s.unit_cost : 0), 0);
  const setPick = (sku: string, change: Partial<Pick>) => setPicks((all) => ({ ...all, [sku]: { ...all[sku]!, ...change } }));

  async function submit() {
    if (!app) return;
    setBusy(true);
    setSaveError(null);
    const made: Created[] = [];
    try {
      for (const [supplier, items] of bySupplier) {
        const lines = items.filter((s) => picks[s.sku]?.on).map((s) => ({ sku: s.sku, quantity: picks[s.sku]!.qty }));
        if (!supplier || lines.length === 0) continue;
        const result = await app.callServerTool({ name: "create_purchase_order", arguments: { supplier, lines, note: "From the reorder form" } });
        if (result.isError) throw new Error(`${supplier}: ${textOf(result)}`);
        made.push(result.structuredContent as Created);
      }
      setCreated(made);
      if (made.length) {
        await app
          .updateModelContext({ content: [{ type: "text", text: `In the reorder form the user created ${made.map((m) => `${m.po_ref} (${m.supplier}, ${m.status})`).join(", ")}.` }] })
          .catch(() => {});
      }
    } catch (e) {
      setCreated(made);
      setSaveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (created.length && !saveError) {
    return (
      <div>
        <h2 className="ok">Purchase orders created</h2>
        <ul>
          {created.map((c) => (
            <li key={c.po_ref}>
              {c.po_ref} to {c.supplier}: {money(c.total, data.currency)}, {c.status.replace("_", " ")}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div>
      <h2>Reorder</h2>
      <p className="muted">Orders of {money(data.approval_threshold, data.currency)} or more wait for a manager's approval.</p>
      {[...bySupplier].map(([supplier, items]) => (
        <section key={supplier || "none"}>
          <h3>{supplier || "No preferred supplier (set one first)"}</h3>
          <table>
            <thead>
              <tr>
                <th></th>
                <th>Product</th>
                <th className="num">On hand</th>
                <th className="num">Order</th>
                <th className="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.sku}>
                  <td>
                    <input type="checkbox" aria-label={`Order ${s.sku}`} disabled={!supplier} checked={picks[s.sku]?.on ?? false} onChange={(e) => setPick(s.sku, { on: e.target.checked })} />
                  </td>
                  <td>{s.sku} {s.name}</td>
                  <td className="num">{s.on_hand} / {s.reorder_point}</td>
                  <td className="num">
                    <input
                      aria-label={`Quantity of ${s.sku}`}
                      type="number"
                      min={1}
                      max={100000}
                      style={{ width: 80 }}
                      value={picks[s.sku]?.qty ?? s.suggested_qty}
                      onChange={(e) => setPick(s.sku, { qty: Math.max(1, Math.min(100000, Number(e.target.value) || 1)) })}
                    />
                  </td>
                  <td className="num">{money((picks[s.sku]?.qty ?? 0) * s.unit_cost, data.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {supplier && <p className="muted">Total: {money(totalFor(items), data.currency)}{totalFor(items) >= data.approval_threshold ? " (needs approval)" : ""}</p>}
        </section>
      ))}
      {saveError && <p className="error" role="alert">{saveError}{created.length ? ` Created before the error: ${created.map((c) => c.po_ref).join(", ")}.` : ""}</p>}
      <button className="primary" onClick={submit} disabled={busy || Object.values(picks).every((p) => !p.on)}>
        {busy ? "Creating…" : "Create purchase orders"}
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
