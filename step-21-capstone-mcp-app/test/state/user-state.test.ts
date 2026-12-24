import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { userState } from "../../src/state/limits";
import { DRAFT_TTL_MS, type UserState, WRITE_LIMIT } from "../../src/state/user-state";
import { tenantObjectName } from "../../src/tenant/keys";
import { hasTestDb, query, seedCompany } from "../db";
import { callConfirmed, callTool } from "../mcp";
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

    await userState(inA).addToDraft({ lines: [{ sku: "A-ONLY-TEA", quantity: 1 }] });
    expect(await userState(inB).getDraft()).toBeNull();
    expect((await userState(inA).getDraft())?.lines).toEqual([{ sku: "A-ONLY-TEA", quantity: 1 }]);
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

  it("adds up quantities for a SKU already in the draft, and keeps the supplier", async () => {
    const stub = userState({ orgId: "draft-org", userId: `adds-${crypto.randomUUID()}` });
    await stub.addToDraft({ lines: [{ sku: "TEA-GRN-500", quantity: 2 }] });
    const result = await stub.addToDraft({ lines: [{ sku: "TEA-GRN-500", quantity: 3 }], supplier: "Margalla Tea Co" });
    expect(result.ok && result.draft.lines).toEqual([{ sku: "TEA-GRN-500", quantity: 5 }]);
    expect(result.ok && result.draft.supplier).toBe("Margalla Tea Co");
  });

  it("lets only one of two simultaneous submits claim the draft", async () => {
    const stub = userState({ orgId: "draft-org", userId: `claim-${crypto.randomUUID()}` });
    await stub.addToDraft({ supplier: "Indus Grain Traders", lines: [{ sku: "SUGAR-1", quantity: 1 }] });
    const [a, b] = await Promise.all([stub.claimDraft(), stub.claimDraft()]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    // While claimed, the draft can't be changed or cleared.
    expect((await stub.addToDraft({ lines: [{ sku: "SALT", quantity: 1 }] })).ok).toBe(false);
    expect((await stub.clearDraft()).ok).toBe(false);
  });

  it("the alarm clears a draft untouched for a day, and keeps a fresh one", async () => {
    const stale = userState({ orgId: "draft-org", userId: `stale-${crypto.randomUUID()}` });
    await stale.addToDraft({ lines: [{ sku: "OLD-TEA", quantity: 1 }] }, Date.now() - DRAFT_TTL_MS - 1000);
    expect(await runDurableObjectAlarm(stale)).toBe(true);
    expect(await stale.getDraft()).toBeNull();

    const fresh = userState({ orgId: "draft-org", userId: `fresh-${crypto.randomUUID()}` });
    await fresh.addToDraft({ lines: [{ sku: "NEW-TEA", quantity: 1 }] });
    await runDurableObjectAlarm(fresh);
    expect((await fresh.getDraft())?.lines).toHaveLength(1);
    // It rescheduled itself for a day after the last change.
    const alarm = await runInDurableObject(fresh, (_obj, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});

describe.skipIf(!hasTestDb)("draft purchase-order tools through /mcp", () => {
  let tokenA: string;
  let tokenB: string;
  let orgA: string;

  beforeAll(async () => {
    const alice = await signUp("Draft A");
    const bob = await signUp("Draft B");
    orgA = alice.orgId;
    await seedCompany(alice.orgId, "a");
    await seedCompany(bob.orgId, "a");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  const poCount = async (orgId: string) =>
    (await query<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [orgId], orgId))[0]!.n;

  it("builds a draft over several calls, then submits it as one purchase order and clears it", async () => {
    const before = await poCount(orgA);
    expect((await callTool("add_to_po_draft", { lines: [{ sku: "RICE-BAS-5", quantity: 2 }] }, tokenA)).isError).toBeFalsy();
    expect((await callTool("add_to_po_draft", { lines: [{ sku: "ATTA-10", quantity: 5 }] }, tokenA)).isError).toBeFalsy();
    const missing = await callTool("submit_po_draft", {}, tokenA);
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toMatch(/no supplier/);

    await callTool("add_to_po_draft", { supplier: "Indus Grain Traders" }, tokenA);
    const viewed = await callTool("view_po_draft", {}, tokenA);
    expect(viewed.structuredContent).toMatchObject({ supplier: "Indus Grain Traders", lines: [{ sku: "RICE-BAS-5", quantity: 2 }, { sku: "ATTA-10", quantity: 5 }] });
    // Another company's user has their own (empty) draft.
    expect((await callTool("view_po_draft", {}, tokenB)).structuredContent).toMatchObject({ lines: [], supplier: null });

    const submitted = await callTool("submit_po_draft", {}, tokenA);
    expect(submitted.isError, submitted.content[0]!.text).toBeFalsy();
    // 2 x 1450 + 5 x 1350 = 9650, under the default 50,000 threshold: approved at once.
    expect(submitted.structuredContent).toMatchObject({ supplier: "Indus Grain Traders", status: "approved", total: 9650 });
    expect(await poCount(orgA)).toBe(before + 1);
    expect((await callTool("view_po_draft", {}, tokenA)).content[0]!.text).toMatch(/empty/);
  });

  it("keeps the draft and saves nothing when a product doesn't exist", async () => {
    const before = await poCount(orgA);
    await callTool("add_to_po_draft", { supplier: "Indus Grain Traders", lines: [{ sku: "GOLD-BAR", quantity: 1 }] }, tokenA);
    const result = await callTool("submit_po_draft", {}, tokenA);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No product with SKU GOLD-BAR/);
    expect(await poCount(orgA)).toBe(before);
    expect((await callTool("view_po_draft", {}, tokenA)).structuredContent).toMatchObject({ lines: [{ sku: "GOLD-BAR", quantity: 1 }] });
    expect((await callConfirmed("clear_po_draft", {}, tokenA)).isError).toBeFalsy();
  });

  it("refuses write tools past 20 a minute with a recoverable error, while reads still work", async () => {
    const user = await signUp("Busy writer");
    const token = await tokenFor(user, user.orgId);
    const results = [];
    for (let i = 0; i < WRITE_LIMIT + 2; i++) results.push(await callTool("add_to_po_draft", { lines: [{ sku: "SUGAR-1", quantity: 1 }] }, token));
    expect(results.slice(0, WRITE_LIMIT).every((r) => !r.isError)).toBe(true);
    const refused = results.at(-1)!;
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/Rate limit reached.*Wait \d+ seconds/);
    // Other write tools share the same limit; read tools don't count.
    expect((await callTool("record_stock_movement", { sku: "SUGAR-1", kind: "receipt", quantity: 1 }, token)).content[0]!.text).toMatch(/Rate limit/);
    expect((await callTool("view_po_draft", {}, token)).isError).toBeFalsy();
    expect((await callTool("view_po_draft", {}, token)).structuredContent).toMatchObject({ lines: [{ sku: "SUGAR-1", quantity: WRITE_LIMIT }] });
  });
});
