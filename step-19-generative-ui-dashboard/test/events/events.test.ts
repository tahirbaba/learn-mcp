import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { deliver, publish } from "../../src/events/publish";
import { checkCallbackUrl, secretBytes, signDelivery } from "../../src/events/webhook";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool, rpc } from "../mcp";
import { addMember, signUp, tokenFor, type TestUser } from "../users";

/**
 * Step 15: business events. The outbox (events written with the order), poll delivery,
 * webhook subscriptions and signed delivery, the list_recent_events fallback, and the
 * two rules this step must keep: one company never sees another's events, and a
 * duplicate is harmless.
 */

const SECRET = `whsec_${btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)))}`;
const HOOK = "https://hooks.example.com/stockroom";

type Recent = { events: { seq: string; eventId: string; name: string; data: Record<string, unknown> }[]; newest_seq: string | null };
type Poll = { events: { eventId: string; name: string; data: Record<string, unknown> }[]; cursor: string; hasMore: boolean };

const order = (date: string, quantity = 1) => ({
  customer_email: "orders@karachifoods.example",
  order_date: date,
  items: [{ product: "Green Tea 500g", quantity }],
});

async function poll(name: string, cursor: string | null, token: string): Promise<Poll> {
  const body = await rpc("events/poll", { name, cursor }, token);
  if (body.error) throw new Error(body.error.message);
  return body.result as Poll;
}

describe("webhook helpers", () => {
  it("accepts only public https host names", () => {
    expect(checkCallbackUrl("https://hooks.example.com/x").ok).toBe(true);
    for (const bad of [
      "http://hooks.example.com/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://10.0.0.5/x",
      "https://[::1]/x",
      "https://metadata.internal/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "not a url",
    ]) {
      expect(checkCallbackUrl(bad).ok, bad).toBe(false);
    }
  });

  it("checks the whsec_ secret and signs the Standard Webhooks way", async () => {
    expect(secretBytes("whsec_short")).toBeNull();
    expect(secretBytes("nope")).toBeNull();
    expect(secretBytes(SECRET)?.length).toBe(32);

    const body = '{"eventId":"e1"}';
    const headers = await signDelivery(SECRET, "msg_e1", body, new Date(1_739_980_800_000));
    expect(headers["webhook-timestamp"]).toBe("1739980800");
    // The receiver's check: HMAC-SHA256 over id.timestamp.body with the same secret.
    const key = await crypto.subtle.importKey("raw", secretBytes(SECRET)!.buffer as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signature = Uint8Array.from(atob(headers["webhook-signature"]!.slice(3)), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(`msg_e1.1739980800.${body}`))).toBe(true);
  });
});

describe.skipIf(!hasTestDb)("events", () => {
  let alice: TestUser;
  let bob: TestUser;
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Events Alice");
    bob = await signUp("Events Bob");
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  it("lists both event types with poll and webhook delivery", async () => {
    const body = await rpc("events/list", {}, tokenA);
    const events = (body.result as { events: { name: string; delivery: string[] }[] }).events;
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(events.every((e) => e.delivery.join() === "poll,webhook")).toBe(true);
    const discover = await rpc("server/discover", {}, tokenA);
    expect(JSON.stringify(discover.result)).toContain("io.modelcontextprotocol/events");
  });

  it("create_order writes order.created with a small payload, and polling returns it once", async () => {
    const start = await poll("order.created", null, tokenA);
    expect(start.events).toEqual([]);

    const created = await callTool("create_order", order("2026-03-10"), tokenA);
    expect(created.isError).toBeFalsy();
    const ref = (created.structuredContent as { order_ref: string }).order_ref;

    const next = await poll("order.created", start.cursor, tokenA);
    expect(next.events).toHaveLength(1);
    expect(next.events[0]!.data).toEqual({ order_ref: ref, order_date: "2026-03-10", customer_name: "Karachi Foods", total: expect.any(String) });
    // No personal data beyond the customer's name.
    expect(JSON.stringify(next.events[0])).not.toMatch(/@|phone|address/i);
    // Polling again from the new cursor: nothing new, so nothing repeats.
    expect((await poll("order.created", next.cursor, tokenA)).events).toEqual([]);
  });

  it("a rolled-back order sends no event", async () => {
    const before = await query<{ n: number }>("SELECT count(*)::int AS n FROM events WHERE org_id = $1", [alice.orgId], alice.orgId);
    const failed = await callTool("create_order", { ...order("2026-03-11"), items: [{ product: "No Such Product", quantity: 1 }] }, tokenA);
    expect(failed.isError).toBe(true);
    const after = await query<{ n: number }>("SELECT count(*)::int AS n FROM events WHERE org_id = $1", [alice.orgId], alice.orgId);
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("sales.threshold_reached fires once a month, not on every later order", async () => {
    const saved = await callTool("update_company_settings", { monthly_sales_target: 1 }, tokenA);
    expect(saved.isError).toBeFalsy();
    await callTool("create_order", order("2026-04-02"), tokenA);
    await callTool("create_order", order("2026-04-03"), tokenA);
    await callTool("create_order", order("2026-04-04"), tokenA);
    const rows = await query<{ data: { month: string } }>(
      "SELECT data FROM events WHERE org_id = $1 AND name = 'sales.threshold_reached' AND dedupe_key = '2026-04'",
      [alice.orgId],
      alice.orgId,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data.month).toBe("2026-04");
  });

  it("tenant isolation: another company never sees these events, by poll or by the fallback tool", async () => {
    const mine = (await callTool("list_recent_events", { limit: 50 }, tokenA)).structuredContent as Recent;
    expect(mine.events.length).toBeGreaterThan(0);

    // Bob polls from the very start, with Alice's event IDs nowhere in reach.
    const bobs = await poll("order.created", "0", tokenB);
    const theirs = (await callTool("list_recent_events", { limit: 50 }, tokenB)).structuredContent as Recent;
    const aliceIds = new Set(mine.events.map((e) => e.eventId));
    expect(bobs.events.some((e) => aliceIds.has(e.eventId))).toBe(false);
    expect(theirs.events.some((e) => aliceIds.has(e.eventId))).toBe(false);
  });

  it("list_recent_events returns newest first, and only newer events after a seq", async () => {
    const first = (await callTool("list_recent_events", { name: "order.created", limit: 2 }, tokenA)).structuredContent as Recent;
    expect(first.events).toHaveLength(2);
    expect(BigInt(first.events[0]!.seq) > BigInt(first.events[1]!.seq)).toBe(true);
    // Same filter: an unfiltered call could see a newer sales.threshold_reached event.
    const none = (await callTool("list_recent_events", { name: "order.created", after: first.newest_seq }, tokenA)).structuredContent as Recent;
    expect(none.events).toEqual([]);
  });

  it("a duplicate publish finds nothing left to claim", async () => {
    // An unpublished event, as an order would leave behind before the queue runs.
    await query(
      "INSERT INTO events (org_id, name, data, dedupe_key, created_by) VALUES ($1, 'order.created', '{}'::jsonb, 'dup-test', $2)",
      [alice.orgId, alice.id],
      alice.orgId,
    );
    const envelope = { orgId: alice.orgId, userId: alice.id, requestId: "test" };
    const claimed = await publish(envelope);
    expect(claimed).toBeGreaterThanOrEqual(1);
    expect(await publish(envelope)).toBe(0);
    const rows = await query("SELECT 1 FROM events WHERE org_id = $1 AND dedupe_key = 'dup-test' AND published_at IS NULL", [alice.orgId], alice.orgId);
    expect(rows).toHaveLength(0);
  });

  it("webhook subscribe checks the URL and secret, and is scoped to the company and user", async () => {
    const bad = await rpc("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "http://hooks.example.com/x", secret: SECRET } }, tokenA);
    expect(bad.error?.message).toMatch(/https/);
    const noSecret = await rpc("events/subscribe", { name: "order.created", delivery: { url: HOOK, secret: "whsec_x" } }, tokenA);
    expect(noSecret.error?.message).toMatch(/secret/);
    const unknown = await rpc("events/subscribe", { name: "order.deleted", delivery: { url: HOOK, secret: SECRET } }, tokenA);
    expect(unknown.error?.message).toMatch(/Unknown event/);

    const ok = await rpc("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret: SECRET }, ttlMs: 600_000 }, tokenA);
    const sub = ok.result as { id: string; refreshBefore: string };
    expect(sub.id).toMatch(/^sub_[0-9a-f]{16}$/);
    // Subscribing again refreshes the same subscription.
    const again = await rpc("events/subscribe", { name: "order.created", delivery: { url: HOOK, secret: SECRET } }, tokenA);
    expect((again.result as { id: string }).id).toBe(sub.id);

    // Bob, in another company, can't remove Alice's subscription with the same URL.
    const theirs = await rpc("events/unsubscribe", { name: "order.created", delivery: { url: HOOK } }, tokenB);
    expect(theirs.error?.message).toMatch(/No such subscription/);
    const stored = await query("SELECT 1 FROM event_webhooks WHERE org_id = $1 AND id = $2", [alice.orgId, sub.id], alice.orgId);
    expect(stored).toHaveLength(1);

    expect((await rpc("events/unsubscribe", { name: "order.created", delivery: { url: HOOK } }, tokenA)).error).toBeUndefined();
  });

  it("delivers a signed POST, and drops a subscriber who left the company", async () => {
    const carol = await signUp("Events Carol");
    await addMember(alice.orgId, carol.id, "member");
    const tokenC = await tokenFor(carol, alice.orgId);
    const ok = await rpc("events/subscribe", { name: "order.created", delivery: { url: `${HOOK}/carol`, secret: SECRET } }, tokenC);
    const subscriptionId = (ok.result as { id: string }).id;
    const event = (await query<{ event_id: string }>("SELECT event_id::text FROM events WHERE org_id = $1 AND name = 'order.created' LIMIT 1", [alice.orgId], alice.orgId))[0]!;
    const message = { kind: "deliver" as const, envelope: { orgId: alice.orgId, userId: alice.id, requestId: "test" }, eventId: event.event_id, subscriptionId };

    const sent: Request[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Request(input, init));
      return new Response("ok");
    }) as typeof fetch;
    expect(await deliver(message, fetcher)).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get("webhook-id")).toBe(`msg_${event.event_id}`);
    expect(sent[0]!.headers.get("webhook-signature")).toMatch(/^v1,/);
    expect(sent[0]!.headers.get("x-mcp-subscription-id")).toBe(subscriptionId);
    expect(((await sent[0]!.json()) as { eventId: string }).eventId).toBe(event.event_id);

    // A redelivery of the same event carries the same webhook-id, so the receiver ignores it.
    await deliver(message, fetcher);
    expect(sent[1]!.headers.get("webhook-id")).toBe(sent[0]!.headers.get("webhook-id"));

    // Carol leaves: the next delivery is dropped and her subscription removed.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.id, alice.orgId).run();
    expect(await deliver(message, fetcher)).toBe("dropped");
    expect(sent).toHaveLength(2);
    const left = await query("SELECT 1 FROM event_webhooks WHERE org_id = $1 AND id = $2", [alice.orgId, subscriptionId], alice.orgId);
    expect(left).toHaveLength(0);
  });
});
