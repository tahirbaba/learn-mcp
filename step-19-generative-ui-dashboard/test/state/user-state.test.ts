import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { userState } from "../../src/state/limits";
import { DRAFT_TTL_MS, type UserState, WRITE_LIMIT } from "../../src/state/user-state";
import { tenantObjectName } from "../../src/tenant/keys";
import { hasTestDb, query, seedCompany } from "../db";
import { callTool } from "../mcp";
import { signUp, tokenFor } from "../users";

/**
 * Step 11: the UserState Durable Object. Naming (never shared across companies), the
 * rate limit under truly simultaneous calls, the clean-up alarm, and the draft tools end
 * to end through /mcp.
 */

const ns = () => env.USER_STATE as DurableObjectNamespace<UserState>;

describe("UserState naming and rate limit (no database needed)", () => {
  it("gives the same user ID in two companies two different objects", async () => {
    const inA = { orgId: "companyA", userId: "same-user" };
    const inB = { orgId: "companyB", userId: "same-user" };
    expect(tenantObjectName(inA)).not.toBe(tenantObjectName(inB));
    expect(ns().idFromName(tenantObjectName(inA)).toString()).not.toBe(ns().idFromName(tenantObjectName(inB)).toString());

    await userState(inA).addToDraft({ items: [{ product: "A-only Tea", quantity: 1 }] });
    expect(await userState(inB).getDraft()).toBeNull();
    expect((await userState(inA).getDraft())?.items).toEqual([{ product: "A-only Tea", quantity: 1 }]);
  });

  it("allows exactly 20 of 30 truly simultaneous write checks, then says when to retry", async () => {
    const who = { orgId: "rate-org", userId: `rate-${crypto.randomUUID()}` };
    const results = await Promise.all(Array.from({ length: 30 }, () => userState(who).checkRate()));
    expect(results.filter((r) => r.ok)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    for (const r of refused) if (!r.ok) expect(r.retry_after_seconds).toBeGreaterThan(0);
  });

  it("lets calls through again once the minute has passed", async () => {
    const stub = userState({ orgId: "rate-org", userId: `window-${crypto.randomUUID()}` });
    const t0 = 1_000_000;
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.checkRate(t0)).ok).toBe(true);
    expect((await stub.checkRate(t0 + 30_000)).ok).toBe(false);
    expect((await stub.checkRate(t0 + 60_001)).ok).toBe(true);
  });

  it("adds up quantities for a product already in the draft, ignoring case", async () => {
    const stub = userState({ orgId: "draft-org", userId: `adds-${crypto.randomUUID()}` });
    await stub.addToDraft({ items: [{ product: "Green Tea 500g", quantity: 2 }] });
    const result = await stub.addToDraft({ items: [{ product: "green tea 500g", quantity: 3 }], customer_email: "x@y.example" });
    expect(result.ok && result.draft.items).toEqual([{ product: "Green Tea 500g", quantity: 5 }]);
    expect(result.ok && result.draft.customer_email).toBe("x@y.example");
  });

  it("lets only one of two simultaneous submits claim the draft", async () => {
    const stub = userState({ orgId: "draft-org", userId: `claim-${crypto.randomUUID()}` });
    await stub.addToDraft({ items: [{ product: "Sugar 1kg", quantity: 1 }] });
    const [a, b] = await Promise.all([stub.claimDraft(), stub.claimDraft()]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    // While claimed, the draft can't be changed or cleared.
    expect((await stub.addToDraft({ items: [{ product: "Salt", quantity: 1 }] })).ok).toBe(false);
    expect((await stub.clearDraft()).ok).toBe(false);
  });

  it("the alarm clears a draft untouched for a day, and keeps a fresh one", async () => {
    const stale = userState({ orgId: "draft-org", userId: `stale-${crypto.randomUUID()}` });
    await stale.addToDraft({ items: [{ product: "Old Tea", quantity: 1 }] }, Date.now() - DRAFT_TTL_MS - 1000);
    expect(await runDurableObjectAlarm(stale)).toBe(true);
    expect(await stale.getDraft()).toBeNull();

    const fresh = userState({ orgId: "draft-org", userId: `fresh-${crypto.randomUUID()}` });
    await fresh.addToDraft({ items: [{ product: "New Tea", quantity: 1 }] });
    await runDurableObjectAlarm(fresh);
    expect((await fresh.getDraft())?.items).toHaveLength(1);
    // It rescheduled itself for a day after the last change.
    const alarm = await runInDurableObject(fresh, (_obj, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});

describe.skipIf(!hasTestDb)("draft order tools through /mcp", () => {
  let tokenA: string;
  let tokenB: string;
  let orgA: string;

  beforeAll(async () => {
    const alice = await signUp("Draft A");
    const bob = await signUp("Draft B");
    orgA = alice.orgId;
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  const orderCount = async (orgId: string) =>
    (await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId], orgId))[0].n;

  it("builds a draft over several calls, then submits it as one order and clears it", async () => {
    const before = await orderCount(orgA);
    expect((await callTool("add_to_draft", { items: [{ product: "Green Tea 500g", quantity: 2 }] }, tokenA)).isError).toBeFalsy();
    expect((await callTool("add_to_draft", { items: [{ product: "Sugar 1kg", quantity: 5 }] }, tokenA)).isError).toBeFalsy();
    const missing = await callTool("submit_draft", {}, tokenA);
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/no customer/);

    await callTool("add_to_draft", { customer_email: "orders@karachifoods.example" }, tokenA);
    const viewed = await callTool("view_draft", {}, tokenA);
    expect(viewed.structuredContent).toMatchObject({ items: [{ product: "Green Tea 500g", quantity: 2 }, { product: "Sugar 1kg", quantity: 5 }], missing: [] });

    // The other company sees none of it.
    const other = await callTool("view_draft", {}, tokenB);
    expect(other.structuredContent).toMatchObject({ items: [], customer_email: null });

    const submitted = await callTool("submit_draft", {}, tokenA);
    expect(submitted.isError, JSON.stringify(submitted.content)).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ customer: "Karachi Foods" });
    expect(await orderCount(orgA)).toBe(before + 1);
    expect((await callTool("view_draft", {}, tokenA)).content[0].text).toMatch(/empty/);
  });

  it("keeps the draft and saves nothing when a product doesn't exist", async () => {
    const before = await orderCount(orgA);
    await callTool("add_to_draft", { customer_email: "orders@karachifoods.example", items: [{ product: "Gold Bar", quantity: 1 }] }, tokenA);
    const result = await callTool("submit_draft", {}, tokenA);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No product named "Gold Bar"/);
    expect(await orderCount(orgA)).toBe(before);
    expect((await callTool("view_draft", {}, tokenA)).structuredContent).toMatchObject({ items: [{ product: "Gold Bar", quantity: 1 }] });
    expect((await callTool("clear_draft", {}, tokenA)).isError).toBeFalsy();
  });

  it("refuses write tools past 20 a minute with a recoverable error, while reads still work", async () => {
    const user = await signUp("Busy writer");
    const token = await tokenFor(user, user.orgId);
    const results = [];
    for (let i = 0; i < WRITE_LIMIT + 2; i++) results.push(await callTool("add_to_draft", { items: [{ product: "Salt 800g", quantity: 1 }] }, token));
    expect(results.slice(0, WRITE_LIMIT).every((r) => !r.isError)).toBe(true);
    const refused = results.at(-1)!;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Rate limit reached.*Wait \d+ seconds/);
    // Other write tools share the same limit; read tools don't count.
    expect((await callTool("create_order", { customer_email: "orders@karachifoods.example", items: [{ product: "Sugar 1kg", quantity: 1 }] }, token)).content[0].text).toMatch(/Rate limit/);
    expect((await callTool("view_draft", {}, token)).isError).toBeFalsy();
    // The draft holds the 20 allowed adds, not 22.
    expect((await callTool("view_draft", {}, token)).structuredContent).toMatchObject({ items: [{ product: "Salt 800g", quantity: WRITE_LIMIT }] });
  });
});
