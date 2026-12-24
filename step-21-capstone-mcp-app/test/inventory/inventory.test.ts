import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, query, seedCompany } from "../db";
import { callConfirmed, callTool, rpc, type ToolResult } from "../mcp";
import { addMember, signUp, type TestUser, tokenFor } from "../users";

/**
 * The core inventory tools, end to end through /mcp: stock levels, movements, suppliers and
 * the purchase-order life cycle (create, approve, receive, cancel), with the manager and
 * staff roles.
 */

const allText = (r: ToolResult) => r.content.map((c) => c.text).join("\n");
type Stock = { products: { sku: string; on_hand: number; status: string }[]; next_cursor: string | null };

describe.skipIf(!hasTestDb)("inventory tools", () => {
  let manager: TestUser;
  let tokenM: string; // manager (company admin)
  let tokenS: string; // staff (member)

  beforeAll(async () => {
    manager = await signUp("Inventory manager");
    const staff = await signUp("Inventory staff");
    await addMember(manager.orgId, staff.id, "member");
    await seedCompany(manager.orgId, "a");
    tokenM = await tokenFor(manager, manager.orgId);
    tokenS = await tokenFor(staff, manager.orgId);
  });

  const onHand = async (sku: string) => ((await callTool("get_product", { sku }, tokenM)).structuredContent as { product: { on_hand: number } }).product.on_hand;

  it("lists stock A to Z with status, pages with a cursor, and filters low stock", async () => {
    const first = (await callTool("list_stock", { limit: 4 }, tokenM)).structuredContent as Stock;
    expect(first.products.map((p) => p.sku)).toEqual(["ATTA-10", "GHEE-1", "OIL-CAN-5", "RICE-BAS-5"]);
    expect(first.next_cursor).toBe("RICE-BAS-5");
    const second = (await callTool("list_stock", { limit: 50, cursor: first.next_cursor }, tokenM)).structuredContent as Stock;
    expect(second.products).toHaveLength(6);
    expect(second.next_cursor).toBeNull();
    const low = (await callTool("list_stock", { only_low: true, limit: 50 }, tokenM)).structuredContent as Stock;
    expect(low.products.every((p) => p.status !== "ok")).toBe(true);
    expect(low.products.find((p) => p.sku === "SUGAR-1")).toMatchObject({ on_hand: 0, status: "out" });
    const search = (await callTool("list_stock", { search: "tea" }, tokenM)).structuredContent as Stock;
    expect(search.products.map((p) => p.sku)).toEqual(["TEA-BLK-950", "TEA-GRN-500"]);
  });

  it("records sales, receipts, adjustments and counts, and never lets stock go below zero", async () => {
    expect(await onHand("TEA-GRN-500")).toBe(50);
    expect((await callTool("record_stock_movement", { sku: "tea-grn-500", kind: "sale", quantity: 5 }, tokenS)).structuredContent).toEqual({ sku: "TEA-GRN-500", change: -5, on_hand: 45 });
    expect((await callTool("record_stock_movement", { sku: "TEA-GRN-500", kind: "receipt", quantity: 10 }, tokenS)).structuredContent).toMatchObject({ on_hand: 55 });
    expect(allText(await callTool("record_stock_movement", { sku: "TEA-GRN-500", kind: "adjustment", quantity: -2 }, tokenS))).toMatch(/needs a non-zero quantity and a note/);
    expect((await callTool("record_stock_movement", { sku: "TEA-GRN-500", kind: "adjustment", quantity: -2, note: "Two packs torn" }, tokenS)).structuredContent).toMatchObject({ on_hand: 53 });
    expect((await callTool("record_stock_movement", { sku: "TEA-GRN-500", kind: "count", quantity: 50 }, tokenS)).structuredContent).toEqual({ sku: "TEA-GRN-500", change: -3, on_hand: 50 });
    const tooMany = await callTool("record_stock_movement", { sku: "TEA-GRN-500", kind: "sale", quantity: 51 }, tokenS);
    expect(tooMany.isError).toBe(true);
    expect(allText(tooMany)).toMatch(/Only 50 pack .* below zero/);
    expect(await onHand("TEA-GRN-500")).toBe(50);
    const product = (await callTool("get_product", { sku: "TEA-GRN-500" }, tokenM)).structuredContent as { movements: { kind: string; note: string }[] };
    expect(product.movements[0]).toMatchObject({ kind: "count" });
    expect(product.movements.map((m) => m.note)).toContain("Two packs torn");
  });

  it("two simultaneous sales of the last units: exactly one succeeds", async () => {
    await callTool("record_stock_movement", { sku: "SPC-HLD-200", kind: "count", quantity: 3 }, tokenM);
    const [a, b] = await Promise.all([
      callTool("record_stock_movement", { sku: "SPC-HLD-200", kind: "sale", quantity: 3 }, tokenM),
      callTool("record_stock_movement", { sku: "SPC-HLD-200", kind: "sale", quantity: 3 }, tokenS),
    ]);
    expect([a.isError ?? false, b.isError ?? false].sort()).toEqual([false, true]);
    expect(await onHand("SPC-HLD-200")).toBe(0);
  });

  it("suppliers: anyone may list them; only a manager may add one, once per name", async () => {
    const list = (await callTool("list_suppliers", {}, tokenS)).structuredContent as { suppliers: { name: string; products: number }[] };
    expect(list.suppliers.map((s) => s.name)).toEqual(["Indus Grain Traders", "Margalla Tea Co", "Sindh Oils Ltd"]);
    expect(list.suppliers[0]!.products).toBe(6);
    expect(allText(await callTool("add_supplier", { name: "Quetta Dry Fruits" }, tokenS))).toMatch(/^403 Forbidden/);
    expect((await callTool("add_supplier", { name: "Quetta Dry Fruits", lead_time_days: 9 }, tokenM)).isError).toBeFalsy();
    expect(allText(await callTool("add_supplier", { name: "quetta dry fruits" }, tokenM))).toMatch(/already has a supplier/);
  });

  it("a purchase order's life: created (awaiting approval), approved by a manager, received into stock", async () => {
    const before = await onHand("RICE-BAS-5");
    const created = await callTool("create_purchase_order", { supplier: "indus grain traders", lines: [{ sku: "RICE-BAS-5", quantity: 40 }], note: "Eid stock" }, tokenS);
    expect(created.isError, allText(created)).toBeFalsy();
    const card = created.structuredContent as { po_ref: string; status: string; total: number; expected_by: string | null };
    // 40 x 1450 = 58,000, at or above 50,000: a manager must approve.
    expect(card).toMatchObject({ status: "awaiting_approval", total: 58000, expected_by: null });
    expect(card.po_ref).toMatch(/^PO-\d{4}$/);

    expect(allText(await callTool("receive_purchase_order", { po_ref: card.po_ref }, tokenS))).toMatch(/awaiting approval, so it can't be moved to received/);
    expect(allText(await callTool("approve_purchase_order", { po_ref: card.po_ref }, tokenS))).toMatch(/^403 Forbidden/);
    const approved = (await callTool("approve_purchase_order", { po_ref: card.po_ref }, tokenM)).structuredContent as { status: string; expected_by: string };
    expect(approved.status).toBe("approved");
    expect(approved.expected_by).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(allText(await callTool("approve_purchase_order", { po_ref: card.po_ref }, tokenM))).toMatch(/is approved, so it can't be moved/);

    const listed = (await callTool("list_purchase_orders", { status: "approved" }, tokenS)).structuredContent as { purchase_orders: { po_ref: string }[] };
    expect(listed.purchase_orders.map((p) => p.po_ref)).toContain(card.po_ref);

    const received = (await callTool("receive_purchase_order", { po_ref: card.po_ref }, tokenS)).structuredContent as { status: string };
    expect(received.status).toBe("received");
    expect(await onHand("RICE-BAS-5")).toBe(before + 40);
    // Receiving twice would double the stock: refused.
    expect((await callTool("receive_purchase_order", { po_ref: card.po_ref }, tokenS)).isError).toBe(true);
    expect(await onHand("RICE-BAS-5")).toBe(before + 40);
  });

  it("a small order is approved at once; the approval threshold is the company's setting", async () => {
    const small = await callTool("create_purchase_order", { supplier: "Margalla Tea Co", lines: [{ sku: "TEA-BLK-950", quantity: 2 }, { sku: "TEA-BLK-950", quantity: 1 }] }, tokenS);
    expect(small.structuredContent).toMatchObject({ status: "approved", total: 3750, lines: [expect.objectContaining({ quantity: 3 })] });
    expect((await callTool("update_company_settings", { approval_threshold: 1000 }, tokenM)).isError).toBeFalsy();
    const now = await callTool("create_purchase_order", { supplier: "Margalla Tea Co", lines: [{ sku: "TEA-BLK-950", quantity: 1 }] }, tokenS);
    expect(now.structuredContent).toMatchObject({ status: "awaiting_approval" });
    await callTool("update_company_settings", { approval_threshold: 50000 }, tokenM);
  });

  it("cancel_purchase_order: only a manager, only after typing the reference, and never after receipt", async () => {
    const made = (await callTool("create_purchase_order", { supplier: "Sindh Oils Ltd", lines: [{ sku: "GHEE-1", quantity: 10 }] }, tokenS)).structuredContent as { po_ref: string };
    expect(allText(await callTool("cancel_purchase_order", { po_ref: made.po_ref, reason: "x" }, tokenS))).toMatch(/^403 Forbidden/);

    // With elicitation: asks for the reference.
    const asked = (await rpc("tools/call", { name: "cancel_purchase_order", arguments: { po_ref: made.po_ref, reason: "Supplier out of stock" } }, tokenM, { elicitation: { form: {} } }))
      .result as { resultType: string; inputRequests: Record<string, { params: { message: string } }> };
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm_action!.params.message).toContain(`type ${made.po_ref}`);

    const done = await callConfirmed("cancel_purchase_order", { po_ref: made.po_ref, reason: "Supplier out of stock" }, tokenM);
    expect(done.structuredContent).toMatchObject({ status: "cancelled", cancelled_reason: "Supplier out of stock" });
    const again = await callConfirmed("cancel_purchase_order", { po_ref: made.po_ref, reason: "again" }, tokenM);
    expect(allText(again)).toMatch(/is cancelled, so it can't be cancelled/);
  });

  it("annotations tell the client which tools only read and which destroy", async () => {
    type T = { name: string; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } };
    const { tools } = (await rpc("tools/list", {}, tokenM)).result as { tools: T[] };
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const name of ["list_stock", "get_product", "list_suppliers", "open_reorder_form", "list_purchase_orders", "get_purchase_order", "show_inventory_dashboard"]) {
      expect(by[name], name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    for (const name of ["record_stock_movement", "create_purchase_order", "approve_purchase_order", "receive_purchase_order", "add_supplier"]) {
      expect(by[name], name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    for (const name of ["cancel_purchase_order", "clear_po_draft", "remove_member"]) {
      expect(by[name], name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("stock history can't be edited: movements and PO lines are insert-only for the connector", async () => {
    const [grants] = await query<{ upd: boolean; del: boolean }>(
      "SELECT has_table_privilege('stockroom_connector', 'stock_movements', 'UPDATE') AS upd, has_table_privilege('stockroom_connector', 'purchase_order_lines', 'DELETE') AS del",
    );
    expect(grants).toEqual({ upd: false, del: false });
    expect(env.TEST_OWNER_URL).not.toBe("");
  });
});
