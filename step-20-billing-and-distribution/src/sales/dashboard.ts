import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { databaseError, type Db, forTenant } from "../tenant/db";
import { uiFor, WIDGETS } from "../widgets/resources";
import { LATEST_YEAR_SQL, QUESTIONS } from "./questions";

/**
 * Step 19: the intent-driven sales dashboard.
 *
 * The user says what they want to see in plain words ("how are we doing?", "who should I
 * call?", "which cities buy most?"). The model maps that to one FOCUS, and this tool
 * chooses the panels for it and fills them with the company's live data, through the same
 * fixed, reviewed queries as answer_business_question (org_id = $1, inside forTenant).
 * The SalesDashboard widget only lays out the panels it is given.
 *
 * Generative UI here means the model picks the screen from intent; it never writes SQL or
 * HTML, and it never picks the company: that comes from the verified token.
 */

export const FOCUSES = ["overview", "products", "customers", "regions", "attention"] as const;
export type Focus = (typeof FOCUSES)[number];

type Kpi = { label: string; value: string; hint?: string };
type Column = { key: string; label: string; numeric?: boolean; money?: boolean };
export type Panel =
  | { kind: "kpis"; kpis: Kpi[] }
  | { kind: "bars"; title: string; bars: { label: string; value: number }[] }
  | { kind: "table"; title: string; columns: Column[]; rows: Record<string, unknown>[] };

const PanelSchema = z.union([
  z.object({ kind: z.literal("kpis"), kpis: z.array(z.object({ label: z.string(), value: z.string(), hint: z.string().optional() })) }),
  z.object({ kind: z.literal("bars"), title: z.string(), bars: z.array(z.object({ label: z.string(), value: z.number() })) }),
  z.object({
    kind: z.literal("table"),
    title: z.string(),
    columns: z.array(z.object({ key: z.string(), label: z.string(), numeric: z.boolean().optional(), money: z.boolean().optional() })),
    rows: z.array(z.record(z.string(), z.unknown())),
  }),
]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const rs = (v: unknown) => `Rs ${Number(v ?? 0).toLocaleString("en-PK", { maximumFractionDigits: 0 })}`;
const monthLabel = (ym: unknown) => MONTHS[Number(String(ym).slice(5, 7)) - 1] ?? String(ym);

async function q(db: Db, name: keyof typeof QUESTIONS, orgId: string, year: number, limit: number): Promise<Record<string, unknown>[]> {
  return (await db.query(QUESTIONS[name].sql, [orgId, year, limit])).rows;
}

/** The panels for one focus. Exported for the tests. */
export async function buildDashboard(db: Db, orgId: string, focus: Focus, year: number): Promise<{ title: string; panels: Panel[] }> {
  const totals = (await q(db, "average_order_value", orgId, year, 1))[0] ?? {};
  const headline: Kpi[] = [
    { label: "Revenue", value: rs(totals.revenue) },
    { label: "Orders", value: String(totals.orders ?? 0) },
    { label: "Average order", value: rs(totals.average_order_value) },
  ];

  if (focus === "overview") {
    const months = await q(db, "monthly_revenue", orgId, year, 12);
    const best = [...months].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0];
    const products = await q(db, "top_products", orgId, year, 5);
    return {
      title: `Sales overview, ${year}`,
      panels: [
        { kind: "kpis", kpis: [...headline, { label: "Best month", value: best ? monthLabel(best.month) : "–", hint: best ? rs(best.revenue) : undefined }] },
        { kind: "bars", title: "Revenue by month", bars: months.map((m) => ({ label: monthLabel(m.month), value: Number(m.revenue) })) },
        { kind: "table", title: "Top 5 products", columns: [{ key: "product", label: "Product" }, { key: "units", label: "Units", numeric: true }, { key: "revenue", label: "Revenue", money: true }], rows: products },
      ],
    };
  }
  if (focus === "products") {
    const products = await q(db, "top_products", orgId, year, 10);
    const categories = await q(db, "revenue_by_category", orgId, year, 10);
    const unsold = await q(db, "unsold_products", orgId, year, 50);
    return {
      title: `Products, ${year}`,
      panels: [
        { kind: "kpis", kpis: [{ label: "Top product", value: String(products[0]?.product ?? "–"), hint: products[0] ? rs(products[0].revenue) : undefined }, { label: "Products not sold", value: String(unsold.length) }, headline[0]!] },
        { kind: "bars", title: "Top products by revenue", bars: products.map((p) => ({ label: String(p.product), value: Number(p.revenue) })) },
        { kind: "table", title: "Revenue by category", columns: [{ key: "category", label: "Category" }, { key: "revenue", label: "Revenue", money: true }], rows: categories },
      ],
    };
  }
  if (focus === "customers") {
    const customers = await q(db, "best_customers", orgId, year, 10);
    const inactive = await q(db, "inactive_customers", orgId, year, 10);
    return {
      title: `Customers, ${year}`,
      panels: [
        { kind: "kpis", kpis: [{ label: "Best customer", value: String(customers[0]?.customer ?? "–"), hint: customers[0] ? rs(customers[0].spent) : undefined }, { label: "Customers to call", value: String(inactive.length), hint: "no order this year" }, headline[1]!] },
        { kind: "bars", title: "Best customers by spend", bars: customers.map((c) => ({ label: String(c.customer), value: Number(c.spent) })) },
        { kind: "table", title: "Customers with no order this year", columns: [{ key: "customer", label: "Customer" }, { key: "city", label: "City" }, { key: "last_order", label: "Last order" }], rows: inactive },
      ],
    };
  }
  if (focus === "regions") {
    const cities = await q(db, "revenue_by_city", orgId, year, 20);
    return {
      title: `Sales by city, ${year}`,
      panels: [
        { kind: "kpis", kpis: [{ label: "Top city", value: String(cities[0]?.city ?? "–"), hint: cities[0] ? rs(cities[0].revenue) : undefined }, { label: "Cities", value: String(cities.length) }, headline[0]!] },
        { kind: "bars", title: "Revenue by city", bars: cities.map((c) => ({ label: String(c.city), value: Number(c.revenue) })) },
      ],
    };
  }
  // attention: what needs someone's action.
  const inactive = await q(db, "inactive_customers", orgId, year, 10);
  const unsold = await q(db, "unsold_products", orgId, year, 10);
  const below = await q(db, "sold_below_list_price", orgId, year, 10);
  return {
    title: `Needs attention, ${year}`,
    panels: [
      { kind: "kpis", kpis: [{ label: "Customers to call", value: String(inactive.length) }, { label: "Products not sold", value: String(unsold.length) }, { label: "Sold below list price", value: String(below.length) }] },
      { kind: "table", title: "Sold below list price", columns: [{ key: "product", label: "Product" }, { key: "list_price", label: "List price", money: true }, { key: "lowest_sale_price", label: "Lowest sale", money: true }, { key: "lines_below_list", label: "Lines", numeric: true }], rows: below },
      { kind: "table", title: "Customers with no order this year", columns: [{ key: "customer", label: "Customer" }, { key: "city", label: "City" }, { key: "last_order", label: "Last order" }], rows: inactive },
      { kind: "table", title: "Products never sold", columns: [{ key: "product", label: "Product" }, { key: "category", label: "Category" }, { key: "list_price", label: "List price", money: true }], rows: unsold },
    ],
  };
}

/** The dashboard as text, for clients that show the model only text. */
function describe(panels: Panel[]): string {
  return panels
    .map((p) => {
      if (p.kind === "kpis") return p.kpis.map((k) => `${k.label}: ${k.value}${k.hint ? ` (${k.hint})` : ""}`).join("; ");
      if (p.kind === "bars") return `${p.title}: ${p.bars.slice(0, 12).map((b) => `${b.label} ${rs(b.value)}`).join(", ") || "none"}`;
      return `${p.title}: ${p.rows.slice(0, 10).map((r) => Object.values(r).join(" / ")).join("; ") || "none"}`;
    })
    .join("\n");
}

export function registerDashboardTool(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "show_sales_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Shows an interactive SALES DASHBOARD (headline numbers, a chart and tables) for the signed-in user's company, chosen from what the user wants to see. Pick the focus from their intent: overview (\"how are we doing?\", \"give me the big picture\"), products (\"what sells?\", \"which categories?\"), customers (\"who are our best customers?\", \"who should I call?\"), regions (\"which cities buy most?\"), attention (\"what needs my attention?\", \"any problems?\"). Use it for a broad look at the business; for one specific chart use get_sales_summary, and for one specific list use answer_business_question or list_orders. Amounts are in Pakistani rupees.",
      inputSchema: z.object({
        focus: z.enum(FOCUSES).describe("What the dashboard is about, from the user's intent."),
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year. Leave it out for the latest year with sales."),
      }),
      outputSchema: z.object({ focus: z.enum(FOCUSES), year: z.number().int(), title: z.string(), subtitle: z.string(), panels: z.array(PanelSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: uiFor(WIDGETS.dashboard),
    },
    async ({ focus, year }) => {
      try {
        const result = await forTenant(ctx, async (db) => {
          const chosen = year ?? Number((await db.query<{ y: number | null }>(LATEST_YEAR_SQL, [ctx.orgId])).rows[0]?.y ?? new Date().getUTCFullYear());
          return { year: chosen, ...(await buildDashboard(db, ctx.orgId, focus, chosen)) };
        });
        const subtitle = `Live data for your company · ${result.year}`;
        return {
          content: [{ type: "text" as const, text: `${result.title}\n${describe(result.panels)}` }],
          structuredContent: { focus, year: result.year, title: result.title, subtitle, panels: result.panels },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
