import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool, rpc } from "../mcp";
import { addMember, signUp, type TestUser, tokenFor } from "../users";

/**
 * The MCP Apps widgets (step 9): each widget tool names its ui:// page, each page is served
 * with the MCP Apps mime type and is self-contained, and the order form only ever shows
 * the caller's own company's customers, in the shared and the dedicated tier.
 */

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };

describe("widget pages", () => {
  let token: string;
  beforeAll(async () => {
    const user = await signUp("Widget viewer");
    token = await tokenFor(user, user.orgId);
  });

  it.each([
    ["orders-table", "Orders"],
    ["sales-chart", "Sales by"],
    ["order-form", "New order"],
    ["report-status", "Sales report"],
    ["dashboard", "Stockroom sales dashboard"],
    ["plan", "Stockroom plan and usage"],
  ])("serves ui://stockroom/v3/%s.html as one self-contained MCP App page", async (name) => {
    const uri = `ui://stockroom/v3/${name}.html`;
    const body = await rpc("resources/read", { uri }, token);
    const [page] = (body.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
    expect(page!.uri).toBe(uri);
    expect(page!.mimeType).toBe("text/html;profile=mcp-app");
    expect(page!.text).toMatch(/^<!doctype html>/i);
    // Everything inlined: the sandbox's CSP would block a script or stylesheet from elsewhere.
    expect(page!.text).not.toMatch(/<script[^>]+src=/i);
    expect(page!.text).not.toMatch(/<link[^>]+stylesheet/i);
  });

  it("links each widget tool to its page, and only those tools", async () => {
    const { tools } = (await rpc("tools/list", {}, token)).result as { tools: Tool[] };
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_orders: "ui://stockroom/v3/orders-table.html",
      get_sales_summary: "ui://stockroom/v3/sales-chart.html",
      open_order_form: "ui://stockroom/v3/order-form.html",
      // Step 14: the TaskStatus widget, for the report tools.
      generate_sales_report: "ui://stockroom/v3/report-status.html",
      get_report_status: "ui://stockroom/v3/report-status.html",
      // Step 19: the intent-driven dashboard.
      show_sales_dashboard: "ui://stockroom/v3/dashboard.html",
      // Step 20: plan and usage.
      get_my_plan: "ui://stockroom/v3/plan.html",
    });
    // The older flat key too, for hosts that still read it.
    expect(tools.find((t) => t.name === "list_orders")?._meta?.["ui/resourceUri"]).toBe("ui://stockroom/v3/orders-table.html");
  });
});

describe.skipIf(!hasTestDb)("the order form's data (tenant isolation)", () => {
  let alice: TestUser; // admin of A (shared)
  let bob: TestUser; // admin of B (dedicated)
  let tokenA: string;
  let tokenB: string;
  const ONLY_B = "Widget Only B Traders";

  type Form = { customers: { name: string; email: string }[]; products: { name: string }[] };

  beforeAll(async () => {
    alice = await signUp("Widget A admin");
    bob = await signUp("Widget B admin");
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')")
      .bind(bob.orgId)
      .run();
    await seedCompany(alice.orgId, "shared");
    await seedCompany(bob.orgId, "dedicated");
    await query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'only-b@widgets.example', 'B City')", [bob.orgId, ONLY_B], bob.orgId, "dedicated");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  it("fills the form with the caller's own customers and products only", async () => {
    const a = (await callTool("open_order_form", {}, tokenA)).structuredContent as Form;
    const b = (await callTool("open_order_form", {}, tokenB)).structuredContent as Form;
    expect(a.products.length).toBe(15);
    expect(a.customers.length).toBeGreaterThan(0);
    expect(b.customers.map((c) => c.name)).toContain(ONLY_B);
    expect(a.customers.map((c) => c.name)).not.toContain(ONLY_B);
  });

  it("saves the form's order through create_order for the caller's company, and refuses another company's customer", async () => {
    const form = (await callTool("open_order_form", {}, tokenA)).structuredContent as Form;
    // What the widget sends with app.callServerTool: the same tool, the same checks.
    const saved = await callTool("create_order", { customer_email: form.customers[0]!.email, items: [{ product: form.products[0]!.name, quantity: 2 }] }, tokenA);
    expect(saved.isError).toBeFalsy();
    const refused = await callTool("create_order", { customer_email: "only-b@widgets.example", items: [{ product: form.products[0]!.name, quantity: 1 }] }, tokenA);
    expect(refused.isError).toBe(true);
  });

  it("re-checks membership on every widget call: a removed member's form call is refused", async () => {
    const mona = await signUp("Widget member");
    await addMember(alice.orgId, mona.id, "member");
    const token = await tokenFor(mona, alice.orgId);
    expect((await callTool("open_order_form", {}, token)).isError).toBeFalsy();
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(alice.orgId, mona.id).run();
    await expect(callTool("open_order_form", {}, token)).rejects.toThrow(/403/);
  });
});
