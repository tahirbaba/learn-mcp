/**
 * Step 20: billing can't be tricked. These must pass before the step is done:
 *   - a member who isn't an admin can't upgrade the company;
 *   - a webhook for a session recorded against company A can't change company B's plan,
 *     even when its metadata (and client_reference_id) name B;
 *   - the same event delivered twice changes the plan once;
 *   - an older event arriving after a newer one doesn't undo it;
 *   - twenty tool calls at once can't pass the usage limit;
 *   - a cancellation while an import is queued stops it at its next run-time check.
 * Plus: the signature check, the URL-mode upgrade, the limit message and the costly-action
 * confirmation. Stripe is never called: fetch is stubbed.
 */
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { signStripePayload, verifyStripeSignature } from "../../src/billing/stripe";
import { monthOf } from "../../src/billing/plans";
import { handleImportMessage, type ImportMessage } from "../../src/imports/consumer";
import { companyUsage } from "../../src/state/limits";
import { hasTestDb, query, seedCompany, setPlan } from "../db";
import { callTool, rpc, type ToolResult } from "../mcp";
import { addMember, signUp, type TestUser, tokenFor } from "../users";

const WEBHOOK_SECRET = "whsec_test_secret_for_tests_only";
const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");
let sessionCounter = 0;

/** Stubs Stripe's Checkout API: every call returns a new cs_test_ session. */
function stubStripe() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://api.stripe.com/")) throw new Error(`unexpected fetch ${url}`);
    const id = `cs_test_${Date.now()}_${sessionCounter++}`;
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
}

async function postWebhook(event: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  const response = await exports.default.fetch("http://localhost/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(body, secret) },
    body,
  });
  return { status: response.status, text: await response.text() };
}

const completed = (id: string, session: string, subscription: string, created: number, extra: Record<string, unknown> = {}) => ({
  id,
  type: "checkout.session.completed",
  created,
  data: { object: { id: session, object: "checkout.session", subscription, customer: "cus_test_1", livemode: false, ...extra } },
});
const deleted = (id: string, subscription: string, created: number) => ({
  id,
  type: "customer.subscription.deleted",
  created,
  data: { object: { id: subscription, object: "subscription", status: "canceled", livemode: false } },
});

async function planOf(orgId: string): Promise<{ plan_id: string; status: string } | undefined> {
  const [row] = await query<{ plan_id: string; status: string }>("SELECT plan_id, status FROM company_plans WHERE org_id = $1", [orgId], orgId);
  return row;
}

/** Starts an upgrade as `token`'s admin and returns the Checkout session ID recorded for it. */
async function startUpgrade(orgId: string, token: string, plan = "pro"): Promise<string> {
  const result = await callTool("upgrade_plan", { plan }, token);
  expect(result.isError, text(result)).toBeFalsy();
  const [row] = await query<{ session_id: string }>("SELECT session_id FROM checkout_sessions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId], orgId);
  return row!.session_id;
}

describe("the Stripe signature check", () => {
  it("accepts Stripe's signature and refuses a wrong secret, a changed body or an old timestamp", async () => {
    const body = '{"id":"evt_1"}';
    const header = await signStripePayload(body, WEBHOOK_SECRET);
    expect(await verifyStripeSignature(body, header, WEBHOOK_SECRET)).toBe(true);
    expect(await verifyStripeSignature(body, header, "whsec_other")).toBe(false);
    expect(await verifyStripeSignature(`${body} `, header, WEBHOOK_SECRET)).toBe(false);
    expect(await verifyStripeSignature(body, null, WEBHOOK_SECRET)).toBe(false);
    const old = await signStripePayload(body, WEBHOOK_SECRET, Date.now() - 10 * 60 * 1000);
    expect(await verifyStripeSignature(body, old, WEBHOOK_SECRET)).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("billing", () => {
  let alice: TestUser; // admin of A
  let bob: TestUser; // admin of B
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Billing A");
    bob = await signUp("Billing B");
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
    // The price IDs npm run stripe:setup would store (test mode).
    await query("UPDATE plans SET stripe_price_id = 'price_test_' || plan_id WHERE plan_id <> 'free'");
  });
  afterEach(() => vi.restoreAllMocks());

  it("get_my_plan: a new company is on Free with its usage, and the widget is linked", async () => {
    const fresh = await signUp("Billing fresh");
    const token = await tokenFor(fresh, fresh.orgId);
    await callTool("view_draft", {}, token);
    const plan = (await callTool("get_my_plan", {}, token)).structuredContent as { plan_id: string; used: number; limit: number; plans: unknown[]; can_upgrade: boolean };
    expect(plan).toMatchObject({ plan_id: "free", used: 1, limit: 300, can_upgrade: true });
    expect(plan.plans).toHaveLength(3);
  });

  it("refuses an upgrade by a member who isn't an admin, and creates no Checkout session", async () => {
    const carol = await signUp("Billing member");
    await addMember(alice.orgId, carol.id, "member");
    const fetchSpy = stubStripe();
    const result = await callTool("upgrade_plan", { plan: "pro" }, await tokenFor(carol, alice.orgId));
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/only a company admin/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an admin's upgrade opens Stripe Checkout: URL-mode elicitation, or a plain link without it", async () => {
    stubStripe();
    const withUrl = await rpc("tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } }, tokenB, { elicitation: { url: {} } });
    const asked = withUrl.result as { resultType: string; requestState: string; inputRequests: Record<string, { method: string; params: { mode: string; url: string } }> };
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.stripe_checkout!.params).toMatchObject({ mode: "url" });
    expect(asked.inputRequests.stripe_checkout!.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    // The retry after the browser step changes nothing: only the webhook changes the plan.
    const retry = await rpc(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "pro" }, inputResponses: { stripe_checkout: { action: "accept" } }, requestState: asked.requestState },
      tokenB,
      { elicitation: { url: {} } },
    );
    expect(text(retry.result as ToolResult)).toMatch(/get_my_plan/);
    expect(await planOf(bob.orgId)).toBeUndefined();

    const plain = await callTool("upgrade_plan", { plan: "pro" }, tokenB);
    expect(text(plain)).toMatch(/https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    const sessions = await query<{ n: number }>("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [bob.orgId], bob.orgId);
    expect(sessions[0]!.n).toBe(2);
  });

  it("refuses a webhook with a bad signature, and ignores a session this server never created", async () => {
    expect((await postWebhook(completed("evt_bad_sig", "cs_test_x", "sub_x", 1), "whsec_wrong")).status).toBe(400);
    const unknown = await postWebhook(completed(`evt_unknown_${Date.now()}`, "cs_test_never_created", "sub_y", 1));
    expect(unknown).toEqual({ status: 200, text: "unknown_session" });
  });

  it("a session recorded against company A can't change company B's plan, even when its metadata names B", async () => {
    stubStripe();
    const isolated = await signUp("Billing A2");
    const victim = await signUp("Billing B2");
    const session = await startUpgrade(isolated.orgId, await tokenFor(isolated, isolated.orgId));
    const now = Math.floor(Date.now() / 1000);
    const forged = completed(`evt_forged_${now}`, session, `sub_forged_${now}`, now, { metadata: { org_id: victim.orgId }, client_reference_id: victim.orgId });
    expect(await postWebhook(forged)).toEqual({ status: 200, text: "applied" });
    expect(await planOf(isolated.orgId)).toMatchObject({ plan_id: "pro", status: "active" });
    expect(await planOf(victim.orgId)).toBeUndefined();
    const victimPlan = (await callTool("get_my_plan", {}, await tokenFor(victim, victim.orgId))).structuredContent as { plan_id: string };
    expect(victimPlan.plan_id).toBe("free");
  });

  it("the same event twice changes the plan once, and an older event can't undo a newer one", async () => {
    stubStripe();
    const dana = await signUp("Billing ordering");
    const token = await tokenFor(dana, dana.orgId);
    const session = await startUpgrade(dana.orgId, token, "business");
    const t = Math.floor(Date.now() / 1000);
    const sub = `sub_order_${t}`;

    const first = completed(`evt_c1_${t}`, session, sub, t);
    expect((await postWebhook(first)).text).toBe("applied");
    expect((await postWebhook(first)).text).toBe("duplicate");
    const events = await query<{ n: number }>("SELECT count(*)::int AS n FROM stripe_events WHERE org_id = $1", [dana.orgId], dana.orgId);
    expect(events[0]!.n).toBe(1);
    expect(await planOf(dana.orgId)).toMatchObject({ plan_id: "business" });

    // The cancellation (newer) arrives, then a delayed copy of an older completion.
    expect((await postWebhook(deleted(`evt_d1_${t}`, sub, t + 200))).text).toBe("applied");
    expect((await postWebhook(completed(`evt_c0_${t}`, session, sub, t + 100))).text).toBe("stale");
    expect(await planOf(dana.orgId)).toMatchObject({ plan_id: "free", status: "canceled" });
    // The usage object heard about the change at once.
    const plan = (await callTool("get_my_plan", {}, token)).structuredContent as { plan_id: string; limit: number };
    expect(plan).toMatchObject({ plan_id: "free", limit: 300 });
  });

  it("twenty tool calls at once can't pass the limit: the company's object counts them one at a time", async () => {
    const erin = await signUp("Billing burst");
    const token = await tokenFor(erin, erin.orgId);
    await callTool("view_draft", {}, token); // creates the object and caches the Free plan
    await runInDurableObject(companyUsage({ orgId: erin.orgId }), async (_instance, state) => {
      await state.storage.put("usage", { month: monthOf(), used: 290 });
    });
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool("view_draft", {}, token)));
    const allowed = results.filter((r) => !r.isError);
    const refused = results.filter((r) => r.isError);
    expect(allowed).toHaveLength(10);
    expect(refused).toHaveLength(10);
    expect(text(refused[0]!)).toMatch(/Monthly limit reached: this company has used 300 of the 300 units/);
    expect(text(refused[0]!)).toMatch(/\/pricing/);
    // get_my_plan still works at the limit, and another company's usage is untouched.
    const plan = (await callTool("get_my_plan", {}, token)).structuredContent as { used: number; remaining: number };
    expect(plan).toMatchObject({ used: 300, remaining: 0 });
    const other = (await callTool("get_my_plan", {}, tokenA)).structuredContent as { used: number };
    expect(other.used).toBeLessThan(300);
  });

  it("a costly action asks first: a one-year report uses 8% of Free, so it needs confirming", async () => {
    const frank = await signUp("Billing costly");
    await seedCompany(frank.orgId);
    const token = await tokenFor(frank, frank.orgId);
    const first = await callTool("start_sales_report", {}, token);
    expect(first.structuredContent).toMatchObject({ confirmation_required: true });
    expect(text(first)).toMatch(/uses 25 of the 300 units your Free plan includes each month \(8%\)/);
    expect(((await callTool("get_my_plan", {}, token)).structuredContent as { used: number }).used).toBe(0);
    const sealed = (first.structuredContent as { confirmation_token: string }).confirmation_token;
    const second = await callTool("start_sales_report", { confirmation_token: sealed }, token);
    expect(second.isError, text(second)).toBeFalsy();
    expect(second.structuredContent).toMatchObject({ status: "running" });
    expect(((await callTool("get_my_plan", {}, token)).structuredContent as { used: number }).used).toBe(25);

    // With elicitation: a form that states the share, before anything is counted.
    const asked = (await rpc("tools/call", { name: "start_sales_report", arguments: {} }, token, { elicitation: { form: {} } })).result as {
      resultType: string;
      inputRequests: Record<string, { params: { message: string } }>;
    };
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm_action!.params.message).toMatch(/8%/);
  });

  it("the Free plan keeps paid features out: a multi-year report and a large import are refused", async () => {
    const george = await signUp("Billing free features");
    const token = await tokenFor(george, george.orgId);
    const report = await callTool("generate_sales_report", { from_year: 2024, to_year: 2025 }, token);
    expect(text(report)).toMatch(/Free plan includes one-year reports only/);
    const csv = ["customer_email,product,quantity", ...Array.from({ length: 101 }, () => "a@a.example,Tea,1")].join("\n");
    const imported = await callTool("bulk_import_orders", { csv }, token);
    expect(text(imported)).toMatch(/imports at most 100 rows/);
  });

  it("a cancellation while an import is queued stops it at its next run-time check", async () => {
    const hana = await signUp("Billing cancel");
    await seedCompany(hana.orgId);
    await setPlan(hana.orgId, "pro");
    const rows = Array.from({ length: 150 }, (_, i) => ({ row_no: i + 1, customer_email: "orders@karachifoods.example", product: "Sugar 1kg", quantity: "1", order_date: "" }));
    const importId = crypto.randomUUID();
    await query("INSERT INTO imports (org_id, import_id, created_by, status, total_rows) VALUES ($1, $2, $3, 'running', $4)", [hana.orgId, importId, hana.id, rows.length], hana.orgId);
    const message: ImportMessage = { envelope: { orgId: hana.orgId, userId: hana.id, requestId: crypto.randomUUID() }, importId, rows: rows.slice(0, 50) };

    // The subscription is cancelled before the queued batch runs.
    await setPlan(hana.orgId, "free", "canceled");
    expect(await handleImportMessage(message)).toBe("dropped");
    const [imp] = await query<{ status: string; refused_reason: string }>("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [hana.orgId, importId], hana.orgId);
    expect(imp).toMatchObject({ status: "refused" });
    expect(imp!.refused_reason).toMatch(/plan changed after this import started/);
    const saved = await query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2", [hana.orgId, importId], hana.orgId);
    expect(saved[0]!.n).toBe(0);
  });

  it("the env setting for a ChatGPT listing is on by default (upgrade links shown)", () => {
    expect(env.SHOW_UPGRADE_LINKS).toBe("true");
  });
});
