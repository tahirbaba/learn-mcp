import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteLimit } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant, toolError } from "../tenant/db";
import { uiFor, WIDGETS } from "../widgets/resources";
import { INVENTORY_SQL } from "./queries";

/**
 * Stock and supplier tools. Every query runs inside forTenant (row-level security sees the
 * caller's company) and says org_id = $1 too. No tool takes a company or user ID.
 * Roles: a company admin is a MANAGER, a member is STAFF. Staff record stock; managers
 * also add suppliers and approve purchase orders.
 */

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const text = (t: string) => [{ type: "text" as const, text: t }];
export const Sku = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{1,31}$/, "A SKU is 2 to 32 letters, digits or dashes, e.g. RICE-BAS-5.");

export function managerOnly(ctx: TenantContext, action: string) {
  if (ctx.role === "admin") return null;
  return toolError(`403 Forbidden: only a manager can ${action}, and your role in this company is staff. Ask a manager to do it.`);
}

const StockRow = z.object({
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  on_hand: z.number().int(),
  reorder_point: z.number().int(),
  reorder_qty: z.number().int(),
  unit_cost: z.number(),
  supplier: z.string().nullable(),
  status: z.enum(["ok", "low", "out"]),
});
type StockRow = z.infer<typeof StockRow> & { product_id: number };

const describeRow = (r: StockRow) => `- ${r.sku} ${r.name}: ${r.on_hand} ${r.unit} on hand (reorder at ${r.reorder_point}) [${r.status}]${r.supplier ? `, from ${r.supplier}` : ""}`;
const publicRow = ({ product_id: _id, ...rest }: StockRow) => rest;

export function registerStockTools(server: McpServer, ctx: TenantContext): void {
  const orgId = ctx.orgId;

  server.registerTool(
    "list_stock",
    {
      title: "Show stock levels",
      description:
        "Shows the signed-in user's company stock as a STOCK TABLE: each product's SKU, name, units on hand, reorder point and status (ok, low or out), A to Z by SKU, one page at a time. Filter by part of a name or SKU, or only_low for what is at or below its reorder point. Use it to see or check stock levels; for a broad overview use show_inventory_dashboard, and to order more use open_reorder_form. If next_cursor is not null, call again with it for the next page.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(80).optional().describe("Part of a product name or SKU, any case."),
        only_low: z.boolean().default(false).describe("Only products at or below their reorder point (low or out)."),
        limit: z.number().int().min(1).max(50).default(20).describe("Products per page (1 to 50)."),
        cursor: z.string().max(40).optional().describe("next_cursor from the previous page."),
      }),
      outputSchema: z.object({ products: z.array(StockRow), next_cursor: z.string().nullable() }),
      annotations: READ_ONLY,
      _meta: uiFor(WIDGETS.stockTable),
    },
    async ({ search, only_low, limit, cursor }) => {
      try {
        const rows = await forTenant(ctx, async (db) => (await db.query(INVENTORY_SQL.LIST_STOCK, [orgId, search ?? null, only_low, cursor ?? "", limit + 1])).rows as StockRow[]);
        const page = rows.slice(0, limit);
        const next = rows.length > limit ? page[page.length - 1]!.sku : null;
        const t = page.length === 0 ? "No products match." : `${page.length} product(s)${next ? " (more: call again with next_cursor)" : ""}:\n${page.map(describeRow).join("\n")}`;
        return { content: text(t), structuredContent: { products: page.map(publicRow), next_cursor: next } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Show one product",
      description:
        "Shows one product of the signed-in user's company by SKU: stock on hand, reorder point and quantity, cost, preferred supplier, and its latest stock movements (receipts, sales, adjustments, counts) with who recorded them. Use it when the user asks about one product or why its stock changed.",
      inputSchema: z.object({ sku: Sku.describe("The product's SKU, e.g. RICE-BAS-5.") }),
      outputSchema: z.object({
        product: StockRow,
        movements: z.array(z.object({ movement_id: z.string(), quantity: z.number().int(), kind: z.string(), note: z.string(), created_by: z.string(), occurred_at: z.string() })),
      }),
      annotations: READ_ONLY,
    },
    async ({ sku }) => {
      try {
        const found = await forTenant(ctx, async (db) => {
          const product = (await db.query(INVENTORY_SQL.PRODUCT, [orgId, sku])).rows[0] as StockRow | undefined;
          if (!product) return null;
          const movements = (await db.query(INVENTORY_SQL.RECENT_MOVEMENTS, [orgId, product.product_id, 10])).rows as {
            movement_id: string;
            quantity: number;
            kind: string;
            note: string;
            created_by: string;
            occurred_at: Date;
          }[];
          return { product, movements: movements.map((m) => ({ ...m, occurred_at: new Date(m.occurred_at).toISOString() })) };
        });
        if (!found) return toolError(`No product with SKU ${sku} in your company. Use list_stock with a search to find the right SKU.`);
        const t = `${describeRow(found.product)}\nLatest movements:\n${found.movements.map((m) => `- ${m.occurred_at.slice(0, 10)} ${m.kind} ${m.quantity > 0 ? "+" : ""}${m.quantity}${m.note ? ` (${m.note})` : ""}`).join("\n") || "(none)"}`;
        return { content: text(t), structuredContent: { product: publicRow(found.product), movements: found.movements } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock change",
      description:
        "Records a change to one product's stock in the signed-in user's company: sale (units out), receipt (units in, not from a purchase order; for an order use receive_purchase_order), adjustment (units in or out, e.g. damaged, with a note saying why) or count (a stock count: give the counted total and the difference is recorded). Stock can never go below zero. Any staff member may use it. Confirm the product and quantity with the user first.",
      inputSchema: z.object({
        sku: Sku.describe("The product's SKU."),
        kind: z.enum(["sale", "receipt", "adjustment", "count"]),
        quantity: z
          .number()
          .int()
          .min(-100000)
          .max(100000)
          .describe("sale and receipt: units (a positive number). adjustment: + or - units. count: the counted total on the shelf (0 or more)."),
        note: z.string().trim().max(300).default("").describe("Why, in a few words (required for an adjustment)."),
      }),
      outputSchema: z.object({ sku: z.string(), change: z.number().int(), on_hand: z.number().int() }),
      annotations: WRITE,
    },
    async ({ sku, kind, quantity, note }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      if ((kind === "sale" || kind === "receipt") && quantity <= 0) return toolError(`For a ${kind}, give the number of units as a positive number.`);
      if (kind === "adjustment" && (quantity === 0 || note === "")) return toolError("An adjustment needs a non-zero quantity and a note saying why.");
      if (kind === "count" && quantity < 0) return toolError("A count is the total on the shelf: 0 or more.");
      try {
        const result = await forTenant(ctx, async (db) => {
          const product = (await db.query(INVENTORY_SQL.PRODUCT, [orgId, sku])).rows[0] as StockRow | undefined;
          if (!product) return { error: `No product with SKU ${sku} in your company.` };
          // Lock the product, so two changes to its stock at once can't both pass the zero check.
          await db.query(INVENTORY_SQL.LOCK_PRODUCT, [orgId, product.product_id]);
          const onHand = Number((await db.query(INVENTORY_SQL.ON_HAND, [orgId, product.product_id])).rows[0].on_hand);
          const change = kind === "sale" ? -quantity : kind === "count" ? quantity - onHand : quantity;
          if (change === 0) return { sku, change: 0, on_hand: onHand };
          if (onHand + change < 0) return { error: `Only ${onHand} ${product.unit} of ${sku} are in stock, so this would go below zero. Nothing was recorded.` };
          await db.query(INVENTORY_SQL.ADD_MOVEMENT, [orgId, product.product_id, change, kind, note, ctx.userId, null]);
          return { sku, change, on_hand: onHand + change };
        });
        if ("error" in result) return toolError(String(result.error));
        const t = result.change === 0 ? `${sku}: the count matches the records (${result.on_hand}). Nothing to change.` : `Recorded. ${sku}: ${result.change > 0 ? "+" : ""}${result.change}, now ${result.on_hand} on hand.`;
        return { content: text(t), structuredContent: result };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  const Supplier = z.object({
    name: z.string(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    lead_time_days: z.number().int().nullable(),
    terms: z.string(),
    products: z.number().int(),
  });

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "Lists the signed-in user's company suppliers with contact details, lead time in days, payment and return terms, and how many products each supplies. Use it when the user asks who supplies what, a supplier's terms, or how long a delivery takes.",
      inputSchema: z.object({}),
      outputSchema: z.object({ suppliers: z.array(Supplier) }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const rows = await forTenant(ctx, async (db) => (await db.query(INVENTORY_SQL.LIST_SUPPLIERS, [orgId])).rows as (z.infer<typeof Supplier> & { supplier_id: number })[]);
        const suppliers = rows.map(({ supplier_id: _id, ...s }) => s);
        const t = suppliers.map((s) => `- ${s.name}: ${s.products} product(s), lead time ${s.lead_time_days ?? "default"} days. Terms: ${s.terms || "none given"}`).join("\n") || "No suppliers yet.";
        return { content: text(t), structuredContent: { suppliers } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description:
        "Adds a supplier to the signed-in user's company. Only a manager may use it; staff get a 403 Forbidden error. Confirm the details with the user before calling it.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120),
        email: z.email().max(200).optional(),
        phone: z.string().trim().max(40).optional(),
        lead_time_days: z.number().int().min(1).max(120).optional().describe("Days from order to delivery."),
        terms: z.string().trim().max(1000).default("").describe("Payment and return terms, as the supplier gives them."),
      }),
      outputSchema: z.object({ name: z.string() }),
      annotations: WRITE,
    },
    async ({ name, email, phone, lead_time_days, terms }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = managerOnly(ctx, "add suppliers");
      if (refused) return refused;
      try {
        const added = await forTenant(ctx, async (db) => (await db.query(INVENTORY_SQL.ADD_SUPPLIER, [orgId, name, email ?? null, phone ?? null, lead_time_days ?? null, terms])).rows[0]);
        if (!added) return toolError(`Your company already has a supplier called ${name}.`);
        return { content: text(`Added supplier ${name}.`), structuredContent: { name } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
