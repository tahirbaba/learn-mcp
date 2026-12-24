/**
 * PoCard: one purchase order, from create_purchase_order, get_purchase_order, approve,
 * receive or submit_po_draft. Its buttons call approve_purchase_order or
 * receive_purchase_order THROUGH THE HOST; the server checks the role (only a manager
 * approves), so the button is a shortcut, not the control.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, Status, textOf, useToolResult } from "./shared";

type Card = {
  po_ref: string;
  supplier: string;
  status: string;
  total: number;
  currency: string;
  note: string;
  created_at: string;
  expected_by: string | null;
  cancelled_reason: string | null;
  lines: { line_no: number; sku: string; name: string; quantity: number; unit_cost: number; amount: number }[];
};

const NEXT: Record<string, { tool: string; label: string } | undefined> = {
  awaiting_approval: { tool: "approve_purchase_order", label: "Approve" },
  approved: { tool: "receive_purchase_order", label: "Mark received" },
};

function PoCard() {
  const { app, data, error } = useToolResult<Card>("Stockroom purchase order");
  const [card, setCard] = useState<Card | null>(null);
  const [busy, setBusy] = useState(false);
  const [actError, setActError] = useState<string | null>(null);
  useEffect(() => setCard(data), [data]);

  if (!card) return <Status error={error} loading />;
  const next = NEXT[card.status];

  async function act() {
    if (!app || !next || !card) return;
    setBusy(true);
    setActError(null);
    try {
      const result = await app.callServerTool({ name: next.tool, arguments: { po_ref: card.po_ref } });
      if (result.isError) throw new Error(textOf(result));
      const updated = result.structuredContent as Card;
      setCard(updated);
      await app.updateModelContext({ content: [{ type: "text", text: `In the purchase-order card the user moved ${updated.po_ref} to ${updated.status}.` }] }).catch(() => {});
    } catch (e) {
      setActError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="row">
        <h2 style={{ margin: 0 }}>{card.po_ref}</h2>
        <span className={`pill ${card.status === "cancelled" ? "pill-out" : card.status === "awaiting_approval" ? "pill-low" : "pill-ok"}`}>{card.status.replace("_", " ")}</span>
      </div>
      <p className="muted">
        To {card.supplier} · created {card.created_at.slice(0, 10)}
        {card.expected_by ? ` · expected by ${card.expected_by}` : ""}
      </p>
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Qty</th>
            <th className="num">Unit cost</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {card.lines.map((l) => (
            <tr key={l.line_no}>
              <td>{l.sku} {l.name}</td>
              <td className="num">{l.quantity}</td>
              <td className="num">{money(l.unit_cost, card.currency)}</td>
              <td className="num">{money(l.amount, card.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p><strong>Total {money(card.total, card.currency)}</strong></p>
      {card.note && <p className="muted">Note: {card.note}</p>}
      {card.cancelled_reason && <p className="muted">Cancelled: {card.cancelled_reason}</p>}
      {actError && <p className="error" role="alert">{actError}</p>}
      {next && (
        <button className="primary" onClick={act} disabled={busy}>
          {busy ? "Working…" : next.label}
        </button>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PoCard />);
