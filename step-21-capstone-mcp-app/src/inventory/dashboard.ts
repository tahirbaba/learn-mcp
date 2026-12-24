import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getSettings } from "../company/settings";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant } from "../tenant/db";
import { uiFor, WIDGETS } from "../widgets/resources";
import { INVENTORY_SQL } from "./queries";
import { READ_ONLY, text } from "./stock-tools";

/** The inventory KPI dashboard: headline numbers, stock value by category, what to reorder first. */
export const Dashboard = z.object({
  currency: z.string(),
  kpis: z.object({
    products: z.number().int(),
    low: z.number().int(),
    out: z.number().int(),
    stock_value: z.number(),
    awaiting_approval: z.number().int(),
    on_order: z.number().int(),
  }),
  value_by_category: z.array(z.object({ category: z.string(), value: z.number() })),
  reorder_first: z.array(z.object({ sku: z.string(), name: z.string(), on_hand: z.number().int(), reorder_point: z.number().int(), supplier: z.string().nullable(), status: z.string() })),
});
export type Dashboard = z.infer<typeof Dashboard>;

export async function buildDashboard(ctx: TenantContext): Promise<Dashboard> {
  const { settings } = await getSettings(ctx);
  return forTenant(ctx, async (db) => {
    const k = (await db.query(INVENTORY_SQL.KPIS, [ctx.orgId])).rows[0];
    const cats = (await db.query(INVENTORY_SQL.VALUE_BY_CATEGORY, [ctx.orgId])).rows as { category: string; value: number }[];
    const low = (await db.query(INVENTORY_SQL.LOW_STOCK, [ctx.orgId, 8])).rows as Dashboard["reorder_first"];
    return {
      currency: settings.currency,
      kpis: {
        products: Number(k.products),
        low: Number(k.low),
        out: Number(k.out),
        stock_value: Math.round(Number(k.stock_value)),
        awaiting_approval: Number(k.awaiting_approval),
        on_order: Number(k.on_order),
      },
      value_by_category: cats.map((c) => ({ category: c.category, value: Math.round(Number(c.value)) })),
      reorder_first: low,
    };
  });
}

export function registerDashboardTool(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Shows the signed-in user's company INVENTORY DASHBOARD: headline numbers (products, how many are low or out of stock, stock value, purchase orders awaiting approval and on order), stock value by category, and the products to reorder first. Use it for an overview, \"how is my stock\", or the start of a weekly review; for the full product list use list_stock.",
      inputSchema: z.object({}),
      outputSchema: Dashboard,
      annotations: READ_ONLY,
      _meta: uiFor(WIDGETS.dashboard),
    },
    async () => {
      try {
        const d = await buildDashboard(ctx);
        const k = d.kpis;
        const t =
          `${k.products} products: ${k.low} low, ${k.out} out of stock. Stock value ${d.currency} ${k.stock_value.toLocaleString("en-US")}. ` +
          `${k.awaiting_approval} purchase order(s) awaiting approval, ${k.on_order} on order.` +
          (d.reorder_first.length ? `\nReorder first: ${d.reorder_first.map((r) => `${r.sku} (${r.on_hand})`).join(", ")}.` : "");
        return { content: text(t), structuredContent: d };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
