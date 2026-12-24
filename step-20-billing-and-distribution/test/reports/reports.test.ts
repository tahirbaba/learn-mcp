import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildReport } from "../../src/reports/workflow";
import { hasTestDb, query, seedCompany, setPlan } from "../db";
import { callTool } from "../mcp";
import { addMember, signUp, tokenFor } from "../users";

/**
 * Step 13: the sales-report Workflow, driven through /mcp like a client would. Durable
 * steps, retries, the approval wait, tenant isolation, and authority re-checked at the
 * moment of publishing.
 */

describe("buildReport (no database needed)", () => {
  it("merges page totals and keeps the top products and customers", () => {
    const page = (month: string, product: string, customer: string, revenue: number) => ({
      lastId: "1",
      orders: 1,
      byMonth: { [month]: { revenue, count: 1 } },
      byProduct: { [product]: { revenue, count: 2 } },
      byCustomer: { [customer]: { revenue, count: 1 } },
    });
    const report = buildReport(2025, [page("2025-02", "Tea", "A", 100), page("2025-01", "Tea", "B", 50.5), page("2025-01", "Rice", "A", 10)]);
    expect(report.orders).toBe(3);
    expect(report.revenue).toBe(160.5);
    expect(report.by_month).toEqual([
      { month: "2025-01", revenue: 60.5, orders: 2 },
      { month: "2025-02", revenue: 100, orders: 1 },
    ]);
    expect(report.top_products[0]).toEqual({ product: "Tea", revenue: 150.5, units: 4 });
    expect(report.top_customers.map((c) => c.customer)).toEqual(["A", "B"]);
  });
});

describe.skipIf(!hasTestDb)("sales report Workflow through /mcp", () => {
  let alice: { id: string; email: string; orgId: string };
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Report A");
    const bob = await signUp("Report B");
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    // Step 20: these tests build multi-year reports, a paid-plan feature.
    await setPlan(alice.orgId, "pro");
    await setPlan(bob.orgId, "pro");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  const yearOrders = async (orgId: string, year: number) =>
    (
      await query<{ n: number }>(
        "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2",
        [orgId, year],
        orgId,
      )
    )[0].n;

  /** Starts a report through the tool and returns the run_id and its Workflow instance. */
  async function start(token: string, introspector: Awaited<ReturnType<typeof introspectWorkflow>>) {
    const started = await callTool("start_sales_report", {}, token);
    expect(started.isError, JSON.stringify(started.content)).toBeFalsy();
    const runId = started.structuredContent!.run_id as string;
    // Each test starts one run inside its own introspector, so it is the only instance.
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0];
    return { runId, year: started.structuredContent!.year as number, instance };
  }

  it("builds the report in steps, waits for approval, then publishes", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const { runId, year, instance } = await start(tokenA, introspector);

    await instance.waitForStepResult({ name: "save report" });
    const ready = await callTool("get_report_status", { run_id: runId }, tokenA);
    expect(ready.structuredContent).toMatchObject({ status: "awaiting_approval", current_step: "waiting for approval", finished: false });
    const report = ready.structuredContent!.report as { orders: number; by_month: unknown[]; top_products: unknown[] };
    expect(report.orders).toBe(await yearOrders(alice.orgId, year));
    expect(report.by_month.length).toBeGreaterThan(0);
    expect(report.top_products.length).toBeGreaterThan(0);

    const approved = await callTool("approve_report", { run_id: runId }, tokenA);
    expect(approved.isError, JSON.stringify(approved.content)).toBeFalsy();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "published" });
    expect((await callTool("get_report_status", { run_id: runId }, tokenA)).structuredContent).toMatchObject({ status: "published", finished: true });
    // Approving again is refused: it isn't waiting any more.
    expect((await callTool("approve_report", { run_id: runId }, tokenA)).content[0].text).toMatch(/status is published/);
  });

  it("refuses a year with no orders and names the latest year that has some", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const latest = (await query<{ y: number }>("SELECT max(extract(year FROM order_date))::int AS y FROM orders WHERE org_id = $1", [alice.orgId], alice.orgId))[0].y;
    const result = await callTool("start_sales_report", { year: 2099 }, tokenA);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`no orders in 2099`);
    expect(result.content[0].text).toContain(`latest year with orders is ${latest}`);
    expect(await introspector.get()).toHaveLength(0);
  });

  it("retries a failed step and still finishes", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 2);
    });
    const { runId, instance } = await start(tokenA, introspector);
    await instance.waitForStepResult({ name: "save report" });
    expect((await callTool("get_report_status", { run_id: runId }, tokenA)).structuredContent).toMatchObject({ status: "awaiting_approval" });
  });

  it("records a step that runs out of retries as failed, with what to do next", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "count orders" }, new Error("Neon timeout"));
    });
    const { runId, instance } = await start(tokenA, introspector);
    await instance.waitForStatus("errored");
    const status = await callTool("get_report_status", { run_id: runId }, tokenA);
    expect(status.structuredContent).toMatchObject({ status: "failed", finished: true });
    expect(status.structuredContent!.next_step).toMatch(/Start a new report/);
  });

  it("only an admin may approve, and another company can't see or approve the run", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const { runId, instance } = await start(tokenA, introspector);
    await instance.waitForStepResult({ name: "save report" });

    const carol = await signUp("Report member");
    await addMember(alice.orgId, carol.id, "member");
    const tokenC = await tokenFor(carol, alice.orgId);
    // A member of the same company may look, but not approve.
    expect((await callTool("get_report_status", { run_id: runId }, tokenC)).structuredContent).toMatchObject({ status: "awaiting_approval" });
    const memberApprove = await callTool("approve_report", { run_id: runId }, tokenC);
    expect(memberApprove.isError).toBe(true);
    expect(memberApprove.content[0].text).toMatch(/Only a company admin/);

    // Bob is an admin, but of another company: he finds nothing, so he can't approve.
    const other = await callTool("get_report_status", { run_id: runId }, tokenB);
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toMatch(/No sales report with that run_id/);
    expect((await callTool("approve_report", { run_id: runId }, tokenB)).content[0].text).toMatch(/No sales report with that run_id/);
    expect((await callTool("get_report_status", { run_id: runId }, tokenA)).structuredContent).toMatchObject({ status: "awaiting_approval" });
  });

  it("does not publish when the approver is demoted between approval and publish", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    // The first publish attempt fails, so the run waits (5 s) before retrying; the
    // approver is demoted in that window, as could happen between approval and publish.
    await introspector.modifyAll(async (m) => {
      await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
    });
    const dave = await signUp("Report approver");
    await addMember(alice.orgId, dave.id, "admin");
    const tokenD = await tokenFor(dave, alice.orgId);

    const { runId, instance } = await start(tokenA, introspector);
    await instance.waitForStepResult({ name: "save report" });
    expect((await callTool("approve_report", { run_id: runId }, tokenD)).isError).toBeFalsy();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(dave.id, alice.orgId).run();

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    const status = await callTool("get_report_status", { run_id: runId }, tokenA);
    expect(status.structuredContent).toMatchObject({ status: "refused", finished: true });
    expect(status.structuredContent!.reason).toMatch(/no longer an admin/);
  }, 30_000);
});
