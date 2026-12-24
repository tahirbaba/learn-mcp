import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool, rpc } from "../mcp";
import { signUp, type TestUser, tokenFor } from "../users";

/**
 * The four MCP Apps widgets: each widget tool names its ui:// page, each page is served with
 * the MCP Apps mime type and is self-contained, and the data each widget gets is only ever
 * the caller's own company's, in the shared and the dedicated tier.
 */

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };
const URI = (name: string) => `ui://stockroom-inventory/v1/${name}.html`;

describe("widget pages", () => {
  let token: string;
  beforeAll(async () => {
    const user = await signUp("Widget viewer");
    token = await tokenFor(user, user.orgId);
  });

  it.each([["stock-table"], ["reorder-form"], ["po-card"], ["dashboard"]])("serves %s as one self-contained MCP App page", async (name) => {
    const uri = URI(name);
    const body = await rpc("resources/read", { uri }, token);
    const [page] = (body.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
    expect(page!.uri).toBe(uri);
    expect(page!.mimeType).toBe("text/html;profile=mcp-app");
    expect(page!.text).toMatch(/^<!doctype html>/i);
    // Everything inlined: the sandbox's CSP would block a script or stylesheet from elsewhere.
    expect(page!.text).not.toMatch(/<script[^>]+src=/i);
    expect(page!.text).not.toMatch(/<link[^>]+stylesheet/i);
    // Small enough for a host to load quickly.
    expect(page!.text.length).toBeLessThan(600_000);
  });

  it("links each widget tool to its page, and only those tools", async () => {
    const { tools } = (await rpc("tools/list", {}, token)).result as { tools: Tool[] };
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_stock: URI("stock-table"),
      open_reorder_form: URI("reorder-form"),
      create_purchase_order: URI("po-card"),
      get_purchase_order: URI("po-card"),
      approve_purchase_order: URI("po-card"),
      receive_purchase_order: URI("po-card"),
      submit_po_draft: URI("po-card"),
      show_inventory_dashboard: URI("dashboard"),
    });
    // The older flat key too, for hosts that still read it.
    expect(tools.find((t) => t.name === "list_stock")?._meta?.["ui/resourceUri"]).toBe(URI("stock-table"));
  });
});

describe.skipIf(!hasTestDb)("the widgets' data (tenant isolation)", () => {
  let alice: TestUser;
  let bob: TestUser;
  let tokenA: string;
  let tokenB: string;
  const ONLY_B = "Widgets Only B Fan";

  beforeAll(async () => {
    alice = await signUp("Widgets A");
    bob = await signUp("Widgets B");
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(bob.orgId).run();
    await seedCompany(alice.orgId, "a", "shared");
    await seedCompany(bob.orgId, "b", "dedicated");
    await query(
      `INSERT INTO products (org_id, sku, name, category_id, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
       SELECT $1, 'WIDGETS-ONLY-B', $2, category_id, 10, 5, 5, (SELECT supplier_id FROM suppliers WHERE org_id = $1 LIMIT 1) FROM categories WHERE org_id = $1 LIMIT 1`,
      [bob.orgId, ONLY_B],
      bob.orgId,
      "dedicated",
    );
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  it("the reorder form suggests only the caller's own low products, grouped by their suppliers", async () => {
    type Form = { suggestions: { sku: string; name: string; supplier: string | null; suggested_qty: number }[]; approval_threshold: number };
    const a = (await callTool("open_reorder_form", {}, tokenA)).structuredContent as Form;
    const b = (await callTool("open_reorder_form", {}, tokenB)).structuredContent as Form;
    expect(a.suggestions.length).toBeGreaterThan(0);
    expect(a.suggestions.every((s) => s.supplier !== null)).toBe(true);
    expect(b.suggestions.map((s) => s.name)).toContain(ONLY_B);
    expect(JSON.stringify(a)).not.toContain(ONLY_B);
    expect(a.approval_threshold).toBe(50000);
  });

  it("the form's submit (create_purchase_order) works for the caller's supplier and refuses B's product", async () => {
    const ok = await callTool("create_purchase_order", { supplier: "Sindh Oils Ltd", lines: [{ sku: "OIL-CAN-5", quantity: 40 }], note: "From the reorder form" }, tokenA);
    expect(ok.isError, ok.content[0]!.text).toBeFalsy();
    // 40 x 2900 = 116,000: at or above the threshold, so it waits for a manager.
    expect(ok.structuredContent).toMatchObject({ status: "awaiting_approval", total: 116000, lines: [expect.objectContaining({ sku: "OIL-CAN-5", quantity: 40 })] });
    const refused = await callTool("create_purchase_order", { supplier: "Sindh Oils Ltd", lines: [{ sku: "WIDGETS-ONLY-B", quantity: 1 }] }, tokenA);
    expect(refused.isError).toBe(true);
    // A product now on an open order leaves the reorder form.
    const after = (await callTool("open_reorder_form", {}, tokenA)).structuredContent as { suggestions: { sku: string }[] };
    expect(after.suggestions.map((s) => s.sku)).not.toContain("OIL-CAN-5");
  });

  it("the dashboard counts only the caller's company", async () => {
    type Dash = { kpis: { products: number; low: number; out: number; stock_value: number } };
    const a = (await callTool("show_inventory_dashboard", {}, tokenA)).structuredContent as Dash;
    const b = (await callTool("show_inventory_dashboard", {}, tokenB)).structuredContent as Dash;
    expect(a.kpis.products).toBe(10);
    expect(b.kpis.products).toBe(9);
    expect(a.kpis.out).toBe(1); // Sugar 1kg: 600 in, 600 sold
  });
});
