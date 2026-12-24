import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getSettings } from "../company/settings";
import { ConfirmationFields, confirmationTokenInput, requireConfirmation } from "../security/confirm";
import { checkWriteLimit } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { databaseError, type Db, forTenant, toolError } from "../tenant/db";
import { uiFor, WIDGETS } from "../widgets/resources";
import { INVENTORY_SQL } from "./queries";
import { managerOnly, READ_ONLY, Sku, text, WRITE } from "./stock-tools";

/**
 * Purchase orders: suggest, create, approve, receive, cancel.
 *
 *   created  -> awaiting_approval (total at or above the company's approval_threshold)
 *            -> approved          (below it; or after a manager approves)
 *   approved -> received          (stock receipts recorded for every line, in the same transaction)
 *   awaiting_approval | approved -> cancelled (a manager, after confirming)
 */

export const PoRef = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^PO-?\d{1,6}$/, "A purchase order reference looks like PO-0003.")
  .describe("The purchase order's reference, e.g. PO-0003.");
const poNumber = (ref: string) => Number(ref.replace(/^PO-?/, ""));

export const PoLine = z.object({
  sku: Sku,
  quantity: z.number().int().min(1).max(100000),
});
export type PoLine = z.infer<typeof PoLine>;

const PoCard = z.object({
  po_ref: z.string(),
  supplier: z.string(),
  status: z.string(),
  total: z.number(),
  currency: z.string(),
  note: z.string(),
  created_at: z.string(),
  expected_by: z.string().nullable(),
  approved_at: z.string().nullable(),
  received_at: z.string().nullable(),
  cancelled_reason: z.string().nullable(),
  lines: z.array(z.object({ line_no: z.number().int(), sku: z.string(), name: z.string(), quantity: z.number().int(), unit_cost: z.number(), amount: z.number() })),
});
type PoCard = z.infer<typeof PoCard>;

type PoRow = {
  po_id: number;
  po_ref: string;
  supplier: string;
  lead_time_days: number | null;
  status: string;
  note: string;
  created_at: Date;
  approved_at: Date | null;
  received_at: Date | null;
  cancelled_reason: string | null;
  total: number;
};

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** One PO as the PO card shows it. */
export async function readPo(db: Db, ctx: TenantContext, ref: string, currency: string, defaultLead: number): Promise<(PoCard & { po_id: number }) | null> {
  const po = (await db.query(INVENTORY_SQL.PO, [ctx.orgId, poNumber(ref)])).rows[0] as PoRow | undefined;
  if (!po) return null;
  const lines = (await db.query(INVENTORY_SQL.PO_LINES, [ctx.orgId, po.po_id])).rows as PoCard["lines"];
  const lead = po.lead_time_days ?? defaultLead;
  const from = po.approved_at ?? po.created_at;
  return {
    po_id: po.po_id,
    po_ref: po.po_ref,
    supplier: po.supplier,
    status: po.status,
    total: Number(po.total),
    currency,
    note: po.note,
    created_at: iso(po.created_at)!,
    expected_by: po.status === "approved" ? new Date(new Date(from).getTime() + lead * 86_400_000).toISOString().slice(0, 10) : null,
    approved_at: iso(po.approved_at),
    received_at: iso(po.received_at),
    cancelled_reason: po.cancelled_reason,
    lines: lines.map(({ line_no, sku, name, quantity, unit_cost, amount }) => ({ line_no, sku, name, quantity, unit_cost: Number(unit_cost), amount: Number(amount) })),
  };
}

const publicCard = ({ po_id: _id, ...card }: PoCard & { po_id: number }): PoCard => card;
const describeCard = (c: PoCard) =>
  `${c.po_ref} to ${c.supplier}: ${c.status.replace("_", " ")}, ${c.currency} ${c.total.toLocaleString("en-US")} (${c.lines.length} line(s))` +
  (c.expected_by ? `, expected by ${c.expected_by}` : "") +
  `\n${c.lines.map((l) => `- ${l.sku} ${l.name} x ${l.quantity} @ ${l.unit_cost}`).join("\n")}`;

/**
 * Creates a purchase order in one transaction (shared by create_purchase_order and the
 * draft's submit_po_draft). The supplier and products must be the caller's company's.
 */
export async function createPurchaseOrder(
  ctx: TenantContext,
  input: { supplier: string; lines: PoLine[]; note: string },
): Promise<{ ok: true; card: PoCard } | { ok: false; error: string }> {
  const { settings } = await getSettings(ctx);
  const merged = new Map<string, number>();
  for (const l of input.lines) merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.quantity);
  if (merged.size > 50) return { ok: false, error: "A purchase order can have at most 50 products." };

  return forTenant(ctx, async (db) => {
    const supplier = (await db.query(INVENTORY_SQL.SUPPLIER_BY_NAME, [ctx.orgId, input.supplier])).rows[0] as { supplier_id: number; name: string } | undefined;
    if (!supplier) return { ok: false as const, error: `No supplier called "${input.supplier}" in your company. Use list_suppliers to see the names.` };
    const products = (await db.query(INVENTORY_SQL.PRODUCTS_BY_SKU, [ctx.orgId, [...merged.keys()]])).rows as { product_id: number; sku: string; unit_cost: number }[];
    const missing = [...merged.keys()].filter((sku) => !products.some((p) => p.sku === sku));
    if (missing.length) return { ok: false as const, error: `No product with SKU ${missing.join(", ")} in your company.` };
    const total = products.reduce((sum, p) => sum + Number(p.unit_cost) * merged.get(p.sku)!, 0);
    const status = total >= settings.approval_threshold ? "awaiting_approval" : "approved";
    const n = Number((await db.query(INVENTORY_SQL.NEXT_PO_NUMBER, [ctx.orgId])).rows[0].n);
    const created = (await db.query(INVENTORY_SQL.CREATE_PO, [ctx.orgId, n, supplier.supplier_id, status, input.note, ctx.userId])).rows[0] as { po_id: number };
    let line = 1;
    for (const p of products) await db.query(INVENTORY_SQL.ADD_PO_LINE, [ctx.orgId, created.po_id, line++, p.product_id, merged.get(p.sku), p.unit_cost]);
    const card = await readPo(db, ctx, `PO-${n}`, settings.currency, settings.default_lead_time_days);
    return { ok: true as const, card: publicCard(card!) };
  });
}

export function registerPurchaseOrderTools(server: McpServer, ctx: TenantContext): void {
  const orgId = ctx.orgId;

  server.registerTool(
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Opens the REORDER FORM for the signed-in user's company: every product at or below its reorder point that isn't already on an open purchase order, with the suggested quantity, grouped by preferred supplier. The user adjusts the quantities and submits, which creates the purchase order(s) with create_purchase_order. Use it when the user wants to reorder, restock or see what to order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        approval_threshold: z.number(),
        suggestions: z.array(z.object({ sku: z.string(), name: z.string(), on_hand: z.number().int(), reorder_point: z.number().int(), suggested_qty: z.number().int(), unit: z.string(), unit_cost: z.number(), supplier: z.string().nullable() })),
      }),
      annotations: READ_ONLY,
      _meta: uiFor(WIDGETS.reorderForm),
    },
    async () => {
      try {
        const { settings } = await getSettings(ctx);
        const rows = await forTenant(ctx, async (db) => (await db.query(INVENTORY_SQL.REORDER_SUGGESTIONS, [orgId])).rows as { sku: string; name: string; on_hand: number; reorder_point: number; reorder_qty: number; unit: string; unit_cost: number; supplier: string | null }[]);
        const suggestions = rows.map((r) => ({ sku: r.sku, name: r.name, on_hand: r.on_hand, reorder_point: r.reorder_point, suggested_qty: r.reorder_qty, unit: r.unit, unit_cost: Number(r.unit_cost), supplier: r.supplier }));
        const t = suggestions.length === 0 ? "Nothing needs reordering: every product is above its reorder point or already on order." : `${suggestions.length} product(s) to reorder:\n${suggestions.map((s) => `- ${s.sku} ${s.name}: ${s.on_hand} on hand, order ${s.suggested_qty} from ${s.supplier ?? "(no supplier)"}`).join("\n")}`;
        return { content: text(t), structuredContent: { currency: settings.currency, approval_threshold: settings.approval_threshold, suggestions } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Creates a purchase order to one supplier of the signed-in user's company, at each product's current cost. If its total is at or above the company's approval threshold it waits for a manager's approval; below it, it is approved at once. Any staff member may create one. Confirm the supplier, products and quantities with the user first. The result is shown as the purchase-order card.",
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).describe("The supplier's name, as list_suppliers shows it."),
        lines: z.array(PoLine).min(1).max(50),
        note: z.string().trim().max(500).default("").describe("Anything the supplier or the approver should know."),
      }),
      outputSchema: PoCard,
      annotations: WRITE,
      _meta: uiFor(WIDGETS.poCard),
    },
    async ({ supplier, lines, note }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      try {
        const created = await createPurchaseOrder(ctx, { supplier, lines, note });
        if (!created.ok) return toolError(created.error);
        return { content: text(`Created. ${describeCard(created.card)}`), structuredContent: created.card };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "Lists the signed-in user's company purchase orders, newest first, optionally by status (awaiting_approval, approved, received, cancelled), with supplier and total. Use it for \"what's on order\", \"what needs approving\" or a supplier's orders; to see one order in full use get_purchase_order.",
      inputSchema: z.object({
        status: z.enum(["awaiting_approval", "approved", "received", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.object({ purchase_orders: z.array(z.object({ po_ref: z.string(), supplier: z.string(), status: z.string(), total: z.number(), created_at: z.string() })) }),
      annotations: READ_ONLY,
    },
    async ({ status, limit }) => {
      try {
        const rows = await forTenant(ctx, async (db) => (await db.query(INVENTORY_SQL.LIST_POS, [orgId, status ?? null, limit])).rows as { po_ref: string; supplier: string; status: string; total: number; created_at: Date }[]);
        const pos = rows.map((r) => ({ ...r, total: Number(r.total), created_at: new Date(r.created_at).toISOString() }));
        const t = pos.length === 0 ? "No purchase orders match." : pos.map((p) => `- ${p.po_ref} ${p.supplier}: ${p.status.replace("_", " ")}, ${p.total.toLocaleString("en-US")}`).join("\n");
        return { content: text(t), structuredContent: { purchase_orders: pos } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Shows one purchase order of the signed-in user's company as the PURCHASE-ORDER CARD: supplier, status, lines, total and the expected delivery date. Use it when the user asks about a specific order (e.g. PO-0003).",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: PoCard,
      annotations: READ_ONLY,
      _meta: uiFor(WIDGETS.poCard),
    },
    async ({ po_ref }) => {
      try {
        const { settings } = await getSettings(ctx);
        const card = await forTenant(ctx, (db) => readPo(db, ctx, po_ref, settings.currency, settings.default_lead_time_days));
        if (!card) return toolError(`No purchase order ${po_ref} in your company. Use list_purchase_orders to find it.`);
        return { content: text(describeCard(card)), structuredContent: publicCard(card) };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  /** approve and receive: move a PO from one status to the next, in the caller's company. */
  const move = async (ref: string, from: string, to: string, onMove?: (db: Db, card: PoCard & { po_id: number }) => Promise<void>) => {
    const { settings } = await getSettings(ctx);
    return forTenant(ctx, async (db) => {
      const card = await readPo(db, ctx, ref, settings.currency, settings.default_lead_time_days);
      if (!card) return { error: `No purchase order ${ref} in your company.` };
      if (card.status !== from) return { error: `${card.po_ref} is ${card.status.replace("_", " ")}, so it can't be moved to ${to}.` };
      const moved = (await db.query(INVENTORY_SQL.SET_PO_STATUS, [orgId, card.po_id, from, to, ctx.userId])).rows[0];
      if (!moved) return { error: `${card.po_ref} changed while you were working on it. Look at it again.` };
      if (onMove) await onMove(db, card);
      return { card: publicCard((await readPo(db, ctx, ref, settings.currency, settings.default_lead_time_days))!) };
    });
  };

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approves a purchase order of the signed-in user's company that is awaiting approval, so it can be sent to the supplier. Only a manager may approve; staff get a 403 Forbidden error. Show the order to the user and get their go-ahead before calling it.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: PoCard,
      annotations: WRITE,
      _meta: uiFor(WIDGETS.poCard),
    },
    async ({ po_ref }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = managerOnly(ctx, "approve purchase orders");
      if (refused) return refused;
      try {
        const r = await move(po_ref, "awaiting_approval", "approved");
        if ("error" in r) return toolError(String(r.error));
        return { content: text(`Approved. ${describeCard(r.card)}`), structuredContent: r.card };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive a delivery",
      description:
        "Marks an approved purchase order of the signed-in user's company as received and adds every line to stock (one receipt per product, linked to the order), all at once. Any staff member may receive. Use it when the supplier's delivery arrives in full.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: PoCard,
      annotations: WRITE,
      _meta: uiFor(WIDGETS.poCard),
    },
    async ({ po_ref }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      try {
        const r = await move(po_ref, "approved", "received", async (db, card) => {
          const lines = (await db.query(INVENTORY_SQL.PO_LINES, [orgId, card.po_id])).rows as { product_id: number; quantity: number }[];
          for (const l of lines) await db.query(INVENTORY_SQL.ADD_MOVEMENT, [orgId, l.product_id, l.quantity, "receipt", `Delivery of ${card.po_ref}`, ctx.userId, card.po_id]);
        });
        if ("error" in r) return toolError(String(r.error));
        return { content: text(`Received. Stock added for ${r.card.lines.length} product(s). ${describeCard(r.card)}`), structuredContent: r.card };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancels a purchase order of the signed-in user's company that hasn't been received yet. Only a manager may cancel. It asks the user to confirm by typing the order's reference (or, for clients without that, returns a confirmation_token to send back). This can't be undone.",
      inputSchema: z.object({
        po_ref: PoRef,
        reason: z.string().trim().min(1).max(300).describe("Why it is cancelled, for the record."),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: PoCard.partial().extend(ConfirmationFields),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, request: ServerContext) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = managerOnly(ctx, "cancel purchase orders");
      if (refused) return refused;
      const ref = `PO-${String(poNumber(args.po_ref)).padStart(4, "0")}`;
      const ask = await requireConfirmation(ctx, request, {
        tool: "cancel_purchase_order",
        args,
        word: ref,
        summary: `This cancels purchase order ${ref} (reason: ${args.reason}).`,
      });
      if (ask) return ask;
      try {
        const { settings } = await getSettings(ctx);
        const r = await forTenant(ctx, async (db) => {
          const card = await readPo(db, ctx, ref, settings.currency, settings.default_lead_time_days);
          if (!card) return { error: `No purchase order ${ref} in your company.` };
          const done = (await db.query(INVENTORY_SQL.CANCEL_PO, [orgId, card.po_id, args.reason])).rows[0];
          if (!done) return { error: `${ref} is ${card.status}, so it can't be cancelled.` };
          return { card: publicCard((await readPo(db, ctx, ref, settings.currency, settings.default_lead_time_days))!) };
        });
        if ("error" in r) return toolError(String(r.error));
        return { content: text(`Cancelled ${ref}.`), structuredContent: r.card };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
