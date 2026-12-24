import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../../src/auth/auth";
import { settingsCacheKey } from "../../src/company/settings";
import { forTenant } from "../../src/tenant/db";
import { hasTestDb, query, seedCompany, type TestDatabase } from "../db";
import { callTool, rpc, callConfirmed } from "../mcp";
import { addMember, signUp, type TestUser, tokenFor } from "../users";

/**
 * The cross-tenant suite (step 7). Two companies:
 *   A  shared tier:    the shared test database, behind HYPERDRIVE, kept apart by RLS
 *   B  dedicated tier: its own test database, behind HYPERDRIVE_ENTERPRISE
 * Each has the demo data plus one order only it has, with a marker in its customer's name.
 * Every test acts as one company and tries to reach the other. It passes only if that fails.
 */

const MARK_A = "Tenancy Only A";
const MARK_B = "Tenancy Only B";

/** A customer and order only this company has (the same shape as the data matrix's). */
async function addMarkedOrder(orgId: string, mark: string, database: TestDatabase) {
  await query(
    `WITH cat AS (SELECT category_id FROM categories WHERE org_id = $1 ORDER BY category_id LIMIT 1),
          p AS (INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $2 || ' Product', category_id, 100 FROM cat RETURNING product_id),
          c AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2 || ' Traders', lower(replace($2, ' ', '-')) || '@tenancy.example', $2 || ' City') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_ref, customer_id, order_date) SELECT $1, $2 || ' Order', customer_id, '2025-12-31' FROM c RETURNING order_id)
     INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, o.order_id, 1, p.product_id, 1, 100 FROM o, p`,
    [orgId, mark],
    orgId,
    database,
  );
}

async function orderCount(orgId: string, database: TestDatabase): Promise<number> {
  const [row] = await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId], orgId, database);
  return row?.n ?? 0;
}

type Page = { orders: { order_ref: string; customer: string }[]; next_cursor: string | null; summary: { matching_orders: number } };
const allText = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

/** Signs a user in on the server's own pages and returns the session cookie. */
async function sessionCookie(email: string): Promise<Headers> {
  const res = await auth.api.signInEmail({ body: { email, password: "a-long-test-password" }, asResponse: true });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return new Headers({ cookie });
}

describe.skipIf(!hasTestDb)("tenant isolation across tiers (test/tenancy)", () => {
  let alice: TestUser; // admin of A (shared)
  let bob: TestUser; // admin of B (dedicated)
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Tenancy A admin");
    bob = await signUp("Tenancy B admin");
    // B is the enterprise company: the operator's one-line change in D1, then its data
    // goes into the dedicated database only.
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')")
      .bind(bob.orgId)
      .run();
    await seedCompany(alice.orgId, "shared");
    await seedCompany(bob.orgId, "dedicated");
    await addMarkedOrder(alice.orgId, MARK_A, "shared");
    await addMarkedOrder(bob.orgId, MARK_B, "dedicated");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  describe("routing", () => {
    it("keeps each company's rows in its own database only", async () => {
      expect(await orderCount(alice.orgId, "shared")).toBeGreaterThan(100);
      expect(await orderCount(alice.orgId, "dedicated")).toBe(0);
      expect(await orderCount(bob.orgId, "dedicated")).toBeGreaterThan(100);
      expect(await orderCount(bob.orgId, "shared")).toBe(0);
    });

    it("sends each company's tool calls to its own database", async () => {
      const a = (await callTool("list_orders", { limit: 5 }, tokenA)).structuredContent as Page;
      const b = (await callTool("list_orders", { limit: 5 }, tokenB)).structuredContent as Page;
      expect(a.summary.matching_orders).toBe(await orderCount(alice.orgId, "shared"));
      expect(b.summary.matching_orders).toBe(await orderCount(bob.orgId, "dedicated"));
    });

    it("list_my_companies says which tier the current company is on, in its text too", async () => {
      const a = await callTool("list_my_companies", {}, tokenA);
      const b = await callTool("list_my_companies", {}, tokenB);
      expect(allText(a)).toMatch(/shared database/);
      expect(allText(b)).toMatch(/dedicated database/);
      expect(a.structuredContent?.current_tier).toBe("shared");
      expect(b.structuredContent?.current_tier).toBe("dedicated");
    });

    it("works the same for every tool on the dedicated tier (no tool knows its tier)", async () => {
      for (const [name, args] of [
        ["get_sales_summary", { group_by: "month" }],
        ["answer_business_question", { question: "top_products" }],
        ["describe_schema", {}],
        ["get_company_settings", {}],
      ] as const) {
        const result = await callTool(name, args, tokenB);
        expect(result.isError, `${name}: ${allText(result)}`).toBeFalsy();
      }
    });
  });

  describe("company A tries to reach company B", () => {
    it("finds none of B's marked data through any read tool", async () => {
      const calls: [string, Record<string, unknown>][] = [
        ["list_orders", { customer: "Tenancy Only B", limit: 50 }],
        ["list_orders", { limit: 50 }],
        ["get_sales_summary", { group_by: "customer" }],
        ["answer_business_question", { question: "best_customers" }],
        ["compare_designs", { topic: "customer_cities" }],
      ];
      for (const [name, args] of calls) {
        const result = await callTool(name, args, tokenA);
        const seen = allText(result) + JSON.stringify(result.structuredContent ?? {});
        expect(seen, name).not.toContain(MARK_B);
      }
      const filtered = (await callTool("list_orders", { customer: "Tenancy Only B" }, tokenA)).structuredContent as Page;
      expect(filtered.summary.matching_orders).toBe(0);
      // ...while A's own marker is there, so the check isn't passing on an empty answer.
      const own = (await callTool("list_orders", { customer: "Tenancy Only A" }, tokenA)).structuredContent as Page;
      expect(own.summary.matching_orders).toBe(1);
    });

    it("a guessed cursor built from B's newest order returns only A's orders", async () => {
      const [bNewest] = await query<{ d: string; id: string }>(
        "SELECT order_date::text AS d, order_id::text AS id FROM orders WHERE org_id = $1 ORDER BY order_date DESC, order_id DESC LIMIT 1",
        [bob.orgId],
        bob.orgId,
        "dedicated",
      );
      const guessed = btoa(JSON.stringify({ d: bNewest?.d, id: bNewest?.id }))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      const result = await callTool("list_orders", { cursor: guessed, limit: 50 }, tokenA);
      const seen = allText(result) + JSON.stringify(result.structuredContent ?? {});
      expect(seen).not.toContain(MARK_B);
      const bRefs = new Set(
        (await query<{ order_ref: string }>("SELECT order_ref FROM orders WHERE org_id = $1 AND order_ref LIKE 'Tenancy%'", [bob.orgId], bob.orgId, "dedicated")).map(
          (r) => r.order_ref,
        ),
      );
      for (const o of (result.structuredContent as Page | undefined)?.orders ?? []) expect(bRefs.has(o.order_ref)).toBe(false);
    });

    it("can't place an order for one of B's customers", async () => {
      const before = await orderCount(bob.orgId, "dedicated");
      const result = await callTool(
        "create_order",
        { customer_email: "tenancy-only-b@tenancy.example", items: [{ product: "Tenancy Only B Product", quantity: 1 }] },
        tokenA,
      );
      expect(result.isError).toBe(true);
      expect(allText(result)).toMatch(/No customer with that email/);
      expect(await orderCount(bob.orgId, "dedicated")).toBe(before);
    });

    it("finds no company data in resources or prompts: only the six static widget pages", async () => {
      // Step 9: resources/list now lists the ui:// widget pages. They are the same HTML for
      // every company and hold no data, so there is still no company URI to guess.
      const listed = (await rpc("resources/list", {}, tokenA)).result as { resources: { uri: string }[] };
      expect(listed.resources.map((r) => r.uri).sort()).toEqual([
        "ui://stockroom/v3/dashboard.html",
        "ui://stockroom/v3/order-form.html",
        "ui://stockroom/v3/orders-table.html",
        "ui://stockroom/v3/plan.html",
        "ui://stockroom/v3/report-status.html",
        "ui://stockroom/v3/sales-chart.html",
      ]);
      for (const [method, params] of [
        ["resources/read", { uri: `stockroom://orders/${bob.orgId}` }],
        ["resources/read", { uri: `note://org:${bob.orgId}:settings` }],
        ["prompts/list", {}],
        ["prompts/get", { name: "sales_report", arguments: { org_id: bob.orgId } }],
      ] as const) {
        // Not found, method not found or an empty list: never another company's data.
        let answer: string;
        try {
          const body = await rpc(method, params, tokenA);
          const lists = body.result as { prompts?: unknown[] } | undefined;
          expect(body.error !== undefined || (lists?.prompts?.length ?? 0) === 0, method).toBe(true);
          answer = JSON.stringify(body);
        } catch (error) {
          answer = (error as Error).message;
          expect(answer, method).toMatch(/not found/i);
        }
        expect(answer).not.toContain(MARK_B);
      }
    });

    it("an extra org_id argument is ignored: A still gets A's data, and B's settings don't change", async () => {
      const page = (await callTool("list_orders", { org_id: bob.orgId, limit: 5 }, tokenA)).structuredContent as Page;
      expect(page.summary.matching_orders).toBe(await orderCount(alice.orgId, "shared"));

      const before = (await callTool("get_company_settings", {}, tokenB)).structuredContent;
      await callTool("update_company_settings", { org_id: bob.orgId, sales_threshold: 1 }, tokenA);
      expect((await callTool("get_company_settings", {}, tokenB)).structuredContent).toEqual(before);
      expect((await callTool("get_company_settings", {}, tokenA)).structuredContent).toEqual(expect.objectContaining({ sales_threshold: 1 }));
    });

    it("KV: settings are cached per company, and an update clears only that company's key", async () => {
      await callTool("update_company_settings", { currency: "USD", fiscal_year_start_month: 1 }, tokenB);
      await callTool("get_company_settings", {}, tokenA); // fills A's entry
      await callTool("get_company_settings", {}, tokenB); // fills B's entry
      const aKey = settingsCacheKey({ orgId: alice.orgId });
      const bKey = settingsCacheKey({ orgId: bob.orgId });
      expect(aKey).toBe(`org:${alice.orgId}:settings`);
      expect(await env.SETTINGS_CACHE.get(aKey, "json")).toEqual(expect.objectContaining({ currency: "PKR" }));
      expect(await env.SETTINGS_CACHE.get(bKey, "json")).toEqual(expect.objectContaining({ currency: "USD", fiscal_year_start_month: 1 }));

      await callTool("update_company_settings", { currency: "AED" }, tokenA);
      expect(await env.SETTINGS_CACHE.get(aKey)).toBeNull(); // cleared, reloaded on next read
      expect(await env.SETTINGS_CACHE.get(bKey, "json")).toEqual(expect.objectContaining({ currency: "USD" })); // untouched
      // Every key in the namespace starts with a company.
      const { keys } = await env.SETTINGS_CACHE.list();
      for (const k of keys) expect(k.name).toMatch(/^org:[^:]+:settings$/);
    });

    it("a query with its WHERE clause removed is still held to the company by row-level security, in both databases", async () => {
      const unfiltered = "SELECT c.name FROM customers c WHERE c.name LIKE 'Tenancy%'";
      const sharedRows = await forTenant({ orgId: alice.orgId, tier: "shared", database: "HYPERDRIVE" }, async (db) => (await db.query(unfiltered)).rows);
      expect(sharedRows).toEqual([{ name: `${MARK_A} Traders` }]);
      const dedicatedRows = await forTenant(
        { orgId: bob.orgId, tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" },
        async (db) => (await db.query(unfiltered)).rows,
      );
      expect(dedicatedRows).toEqual([{ name: `${MARK_B} Traders` }]);
      // And if a bug routed A to the dedicated database, A would still see nothing of B's.
      const misrouted = await forTenant(
        { orgId: alice.orgId, tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" },
        async (db) => (await db.query(unfiltered)).rows,
      );
      expect(misrouted).toEqual([]);
    });

    it("switching to a company the user doesn't belong to is refused with 403", async () => {
      await expect(rpc("tools/list", {}, await tokenFor(alice, bob.orgId))).rejects.toThrow(/HTTP 403/);
      await expect(callTool("list_orders", {}, await tokenFor(bob, alice.orgId))).rejects.toThrow(/HTTP 403/);
    });
  });

  describe("a company's life: roles, removal and invitations", () => {
    it("a member gets 403 from every admin tool", async () => {
      const staff = await signUp("Tenancy A member");
      await addMember(alice.orgId, staff.id, "member");
      const token = await tokenFor(staff, alice.orgId);
      for (const [name, args] of [
        ["list_company_members", {}],
        ["update_company_settings", { currency: "USD" }],
        ["invite_member", { email: "someone@example.com" }],
        ["remove_member", { email: alice.email }],
      ] as const) {
        const result = await callTool(name, args, token);
        expect(result.isError, name).toBe(true);
        expect(allText(result), name).toMatch(/^403 Forbidden/);
      }
      // ...but may read the settings.
      expect((await callTool("get_company_settings", {}, token)).isError).toBeFalsy();
    });

    it("a demoted admin loses the admin tools on the next call", async () => {
      const deputy = await signUp("Tenancy A deputy");
      await addMember(alice.orgId, deputy.id, "admin");
      const token = await tokenFor(deputy, alice.orgId);
      expect((await callTool("list_company_members", {}, token)).isError).toBeFalsy();
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(deputy.id, alice.orgId).run();
      expect(allText(await callTool("list_company_members", {}, token))).toMatch(/^403 Forbidden/);
    });

    it("remove_member: the removed person's existing token stops working on the next request", async () => {
      const carol = await signUp("Tenancy A carol");
      await addMember(alice.orgId, carol.id, "member");
      const carolToken = await tokenFor(carol, alice.orgId);
      expect((await callTool("list_orders", { limit: 1 }, carolToken)).isError).toBeFalsy();

      const removed = await callConfirmed("remove_member", { email: carol.email.toUpperCase() }, tokenA);
      expect(removed.isError, allText(removed)).toBeFalsy();
      await expect(callTool("list_orders", { limit: 1 }, carolToken)).rejects.toThrow(/HTTP 403/);
      // Her personal company is untouched.
      expect((await callTool("list_orders", { limit: 1 }, await tokenFor(carol, carol.orgId))).isError).toBeFalsy();
    });

    it("remove_member refuses yourself, unknown emails and people in other companies, so a company keeps an admin", async () => {
      expect(allText(await callTool("remove_member", { email: alice.email }, tokenA))).toMatch(/can't remove yourself/);
      // B's admin is in another company: to A, that person simply isn't a member.
      expect(allText(await callTool("remove_member", { email: bob.email }, tokenA))).toMatch(/No member of this company/);
      expect(allText(await callTool("remove_member", { email: "nobody@example.com" }, tokenA))).toMatch(/No member of this company/);
      expect(await env.AUTH_DB.prepare("SELECT 1 FROM member WHERE userId = ? AND organizationId = ?").bind(bob.id, bob.orgId).first()).not.toBeNull();

      // Two admins: either may remove the other, and the one left is still an admin.
      const owner = await signUp("Tenancy two-admin owner");
      const second = await signUp("Tenancy two-admin second");
      await addMember(owner.orgId, second.id, "admin");
      const ok = await callConfirmed("remove_member", { email: owner.email }, await tokenFor(second, owner.orgId));
      expect(ok.isError, allText(ok)).toBeFalsy();
      expect(allText(await callTool("remove_member", { email: second.email }, await tokenFor(second, owner.orgId)))).toMatch(/can't remove yourself/);
    });

    it("an invitation is accepted only by a signed-in user with the matching, VERIFIED email", async () => {
      const inviteeEmail = `invitee${Date.now()}@example.com`;
      const invited = await callTool("invite_member", { email: inviteeEmail, role: "member" }, tokenA);
      expect(invited.isError, allText(invited)).toBeFalsy();
      const link = (invited.structuredContent as { invitation_link: string }).invitation_link;
      expect(link).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
      const invitationId = new URL(link).searchParams.get("id") ?? "";

      // Someone else, even with a verified email, can't take it.
      const stranger = await signUp("Tenancy stranger");
      await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(stranger.id).run();
      await expect(auth.api.acceptInvitation({ body: { invitationId }, headers: await sessionCookie(stranger.email) })).rejects.toThrow();

      // The invitee signs up: their email isn't verified yet, so accepting is refused.
      const { user } = await auth.api.signUpEmail({ body: { name: "Invitee", email: inviteeEmail, password: "a-long-test-password" } });
      await expect(auth.api.acceptInvitation({ body: { invitationId }, headers: await sessionCookie(inviteeEmail) })).rejects.toThrow(/verif/i);
      expect(await env.AUTH_DB.prepare("SELECT 1 FROM member WHERE userId = ? AND organizationId = ?").bind(user.id, alice.orgId).first()).toBeNull();

      // The operator verifies the address by hand (no email is sent); now it works.
      await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(user.id).run();
      await auth.api.acceptInvitation({ body: { invitationId }, headers: await sessionCookie(inviteeEmail) });
      const member = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
        .bind(user.id, alice.orgId)
        .first<{ role: string }>();
      expect(member?.role).toBe("member");

      // They now belong to two companies; the connection still speaks for the one in the token.
      const companies = await callTool("list_my_companies", {}, await tokenFor({ id: user.id }, alice.orgId));
      const list = (companies.structuredContent as { companies: { current: boolean; role: string }[] }).companies;
      expect(list).toHaveLength(2);
      expect(list.filter((c) => c.current)).toHaveLength(1);
      expect(allText(companies)).toMatch(/reconnect/);

      // Inviting someone who is already a member is refused.
      expect(allText(await callTool("invite_member", { email: inviteeEmail }, tokenA))).toMatch(/already a member/);
    });
  });
});
