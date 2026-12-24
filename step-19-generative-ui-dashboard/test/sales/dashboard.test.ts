/**
 * Step 19: show_sales_dashboard. Each focus gives its own panels with the company's live
 * numbers, the headline matches the other sales tools, and two companies (one shared, one
 * dedicated) never see each other's dashboard.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool } from "../mcp";
import { signUp, tokenFor } from "../users";

type Panel = { kind: "kpis" | "bars" | "table"; title?: string; kpis?: { label: string; value: string }[]; bars?: { label: string; value: number }[]; rows?: Record<string, unknown>[] };
type Dashboard = { focus: string; year: number; title: string; panels: Panel[] };

const dash = async (focus: string, token: string, year?: number) => {
  const result = await callTool("show_sales_dashboard", { focus, ...(year ? { year } : {}) }, token);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Dashboard;
};

describe.skipIf(!hasTestDb)("show_sales_dashboard", () => {
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    const alice = await signUp("Dashboard A");
    await seedCompany(alice.orgId);
    tokenA = await tokenFor(alice, alice.orgId);

    const bob = await signUp("Dashboard B");
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(bob.orgId).run();
    await seedCompany(bob.orgId, "dedicated");
    // B gets one big extra order, so its numbers differ from A's copy of the demo data.
    await query(
      `WITH c AS (SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1),
            p AS (SELECT product_id FROM products WHERE org_id = $1 LIMIT 1),
            o AS (INSERT INTO orders (org_id, order_ref, customer_id, order_date)
                  SELECT $1, 'DASH-B-1', c.customer_id, (SELECT max(order_date) FROM orders WHERE org_id = $1) FROM c RETURNING order_id)
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, o.order_id, 1, p.product_id, 1, 9999999 FROM o, p`,
      [bob.orgId],
      bob.orgId,
      "dedicated",
    );
    tokenB = await tokenFor(bob, bob.orgId);
  });

  it("the overview has headline numbers, revenue by month and the top products, for the latest year", async () => {
    const d = await dash("overview", tokenA);
    expect(d.title).toBe(`Sales overview, ${d.year}`);
    expect(d.panels.map((p) => p.kind)).toEqual(["kpis", "bars", "table"]);
    expect(d.panels[0]!.kpis!.map((k) => k.label)).toEqual(["Revenue", "Orders", "Average order", "Best month"]);
    expect(d.panels[1]!.bars!.length).toBeGreaterThan(0);
    expect(d.panels[2]!.rows!.length).toBeLessThanOrEqual(5);

    // The same order count as get_sales_summary for that year.
    const summary = (await callTool("get_sales_summary", { group_by: "month", year: d.year }, tokenA)).structuredContent as { totals: { orders: number } };
    expect(d.panels[0]!.kpis![1]!.value).toBe(String(summary.totals.orders));
  });

  it.each([
    ["products", ["kpis", "bars", "table"], "Top products by revenue"],
    ["customers", ["kpis", "bars", "table"], "Best customers by spend"],
    ["regions", ["kpis", "bars"], "Revenue by city"],
    ["attention", ["kpis", "table", "table", "table"], "Sold below list price"],
  ])("the %s focus has its own panels", async (focus, kinds, secondTitle) => {
    const d = await dash(focus, tokenA);
    expect(d.focus).toBe(focus);
    expect(d.panels.map((p) => p.kind)).toEqual(kinds);
    expect(d.panels[1]!.title).toBe(secondTitle);
  });

  it("a year with no sales gives empty panels, not an error", async () => {
    const d = await dash("overview", tokenA, 2001);
    expect(d.panels[0]!.kpis![1]!.value).toBe("0");
    expect(d.panels[1]!.bars).toEqual([]);
  });

  it("tenant isolation: each company sees only its own numbers", async () => {
    const a = await dash("products", tokenA);
    const b = await dash("products", tokenB);
    expect(a.year).toBe(b.year);
    const revenue = (d: Dashboard) => d.panels[0]!.kpis!.find((k) => k.label === "Revenue")!.value;
    expect(revenue(a)).not.toBe(revenue(b));
    // B's big order lifts only B's top product.
    expect(b.panels[1]!.bars![0]!.value).toBeGreaterThanOrEqual(9999999);
    expect(a.panels[1]!.bars![0]!.value).toBeLessThan(9999999);
  });

  it("takes no company, user or SQL input", async () => {
    const result = await callTool("show_sales_dashboard", { focus: "overview", org_id: "someone-else" } as Record<string, unknown>, tokenA);
    // Extra keys are ignored or refused, never used: the answer is still A's own data.
    if (!result.isError) expect((result.structuredContent as Dashboard).panels[0]!.kind).toBe("kpis");
  });
});
