import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, query, seedCompany } from "./db";
import { callTool, rpc } from "./mcp";
import { signUp, tokenFor } from "./users";

type Page = {
  orders: { order_ref: string; order_date: string; customer: string; total: string }[];
  next_cursor: string | null;
  summary: { matching_orders: number; matching_revenue: string };
};

describe.skipIf(!hasTestDb)("list_orders, get_sales_summary and create_order", () => {
  let token: string;
  let orgId: string;

  beforeAll(async () => {
    const user = await signUp("Order Desk");
    orgId = user.orgId;
    await seedCompany(orgId);
    token = await tokenFor(user, orgId);
  });

  describe("list_orders", () => {
    it("pages through every order exactly once, newest first", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const result = await callTool("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) }, token);
        expect(result.isError).toBeFalsy();
        const page = result.structuredContent as Page;
        expect(page.summary.matching_orders).toBe(180);
        seen.push(...page.orders.map((o) => o.order_ref));
        cursor = page.next_cursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(4); // 50 + 50 + 50 + 30
      expect(new Set(seen).size).toBe(180);
    });

    it("keeps each page small and says how much matches in total", async () => {
      const page = (await callTool("list_orders", {}, token)).structuredContent as Page;
      expect(page.orders).toHaveLength(20); // the default page size
      expect(page.summary).toEqual(expect.objectContaining({ matching_orders: 180, matching_revenue: "2283636.00" }));
      const dates = page.orders.map((o) => o.order_date);
      expect([...dates].sort().reverse()).toEqual(dates);
    });

    it("filters by date range, customer and product", async () => {
      const byCustomer = (await callTool("list_orders", { customer: "ali", limit: 50 }, token)).structuredContent as Page;
      expect(byCustomer.orders.length).toBeGreaterThan(0);
      expect(byCustomer.orders.every((o) => o.customer === "Ali Traders")).toBe(true);

      const december = (await callTool("list_orders", { from: "2025-12-01", to: "2025-12-31", limit: 50 }, token)).structuredContent as Page;
      expect(december.orders.every((o) => o.order_date.startsWith("2025-12"))).toBe(true);
      expect(december.summary.matching_orders).toBe(december.orders.length);

      const tea = (await callTool("list_orders", { product: "TEA" }, token)).structuredContent as Page;
      expect(tea.summary.matching_orders).toBeGreaterThan(0);
      expect(tea.summary.matching_orders).toBeLessThan(180);
    });

    it("puts the cursor in the text too, for clients that show the model only the text", async () => {
      const first = await callTool("list_orders", { limit: 5 }, token);
      const cursor = (first.structuredContent as Page).next_cursor!;
      expect(first.content[0].text).toContain(`cursor: "${cursor}"`);
      const last = await callTool("list_orders", { from: "2025-01-01", to: "2025-01-10" }, token);
      expect(last.content[0].text).toMatch(/This is the last page\.$/);
    });

    it("gives clear, recoverable errors for a bad cursor or date range", async () => {
      const badCursor = await callTool("list_orders", { cursor: "not-a-cursor" }, token);
      expect(badCursor.isError).toBe(true);
      expect(badCursor.content[0].text).toMatch(/cursor isn't valid/);
      const backwards = await callTool("list_orders", { from: "2025-12-01", to: "2025-01-01" }, token);
      expect(backwards.isError).toBe(true);
    });
  });

  describe("get_sales_summary", () => {
    it("totals the year by month, product or customer", async () => {
      const byMonth = await callTool("get_sales_summary", { group_by: "month" }, token);
      const out = byMonth.structuredContent as { year: number; totals: { orders: number; revenue: string }; rows: { month: string }[] };
      expect(out.year).toBe(2025);
      expect(out.totals).toEqual(expect.objectContaining({ orders: 180, revenue: "2283636.00" }));
      expect(out.rows).toHaveLength(12);

      const byProduct = (await callTool("get_sales_summary", { group_by: "product", limit: 3 }, token)).structuredContent as { rows: { product: string }[] };
      expect(byProduct.rows).toHaveLength(3);

      // Every row is in the text as well, not only in structuredContent.
      const allProducts = await callTool("get_sales_summary", { group_by: "product", limit: 50 }, token);
      const rows = (allProducts.structuredContent as { rows: { product: string }[] }).rows;
      expect(rows.length).toBeGreaterThan(12);
      for (const row of rows) expect(allProducts.content[0].text).toContain(row.product);
      expect(allProducts.content[0].text).not.toMatch(/more \(see structured content\)/);
      const byCustomer = (await callTool("get_sales_summary", { group_by: "customer", limit: 3 }, token)).structuredContent as { rows: { customer: string }[] };
      expect(byCustomer.rows).toHaveLength(3);
    });
  });

  describe("create_order", () => {
    it("saves the order and its lines at today's list price, in one transaction", async () => {
      const result = await callTool(
        "create_order",
        {
          customer_email: "ORDERS@karachifoods.example",
          order_date: "2026-01-15",
          items: [
            { product: "green tea 500g", quantity: 3 },
            { product: "Floor Cleaner 1L", quantity: 2 },
          ],
        },
        token,
      );
      expect(result.isError).toBeFalsy();
      const order = result.structuredContent as { order_ref: string; customer: string; total: string; lines: { unit_price: string }[] };
      expect(order.order_ref).toMatch(/^WEB-20260115-[A-Z0-9]{6}$/);
      expect(order.customer).toBe("Karachi Foods");
      expect(order.lines[1].unit_price).toBe("418.00"); // Floor Cleaner's list price

      const [saved] = await query<{ lines: number; total: string }>(
        `SELECT count(*)::int AS lines, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS total
           FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_ref = $2`,
        [orgId, order.order_ref],
        orgId,
      );
      expect(saved).toEqual({ lines: 2, total: order.total });

      // The new order is now the newest one, and 2026 has sales.
      const page = (await callTool("list_orders", { limit: 1 }, token)).structuredContent as Page;
      expect(page.orders[0].order_ref).toBe(order.order_ref);
    });

    it("saves nothing when one product doesn't exist", async () => {
      const before = await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId], orgId);
      const result = await callTool(
        "create_order",
        { customer_email: "orders@karachifoods.example", items: [{ product: "Green Tea 500g", quantity: 1 }, { product: "Gold Bar", quantity: 1 }] },
        token,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/No product named "Gold Bar"/);
      const after = await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId], orgId);
      expect(after[0].n).toBe(before[0].n);
    });

    it("rejects invalid input before touching the database", async () => {
      const cases = [
        { customer_email: "not-an-email", items: [{ product: "Green Tea 500g", quantity: 1 }] },
        { customer_email: "orders@karachifoods.example", items: [] },
        { customer_email: "orders@karachifoods.example", items: [{ product: "Green Tea 500g", quantity: 0 }] },
        { customer_email: "orders@karachifoods.example", items: [{ product: "Sugar 1kg", quantity: 1 }, { product: "SUGAR 1KG", quantity: 2 }] },
      ];
      for (const args of cases) {
        const response = await rpc("tools/call", { name: "create_order", arguments: args }, token);
        const result = response.result as { isError?: boolean } | undefined;
        expect(response.error !== undefined || result?.isError === true, JSON.stringify(args)).toBe(true);
      }
      const future = await callTool(
        "create_order",
        { customer_email: "orders@karachifoods.example", order_date: "2999-01-01", items: [{ product: "Sugar 1kg", quantity: 1 }] },
        token,
      );
      expect(future.isError).toBe(true);
      expect(future.content[0].text).toMatch(/in the future/);
    });
  });
});
