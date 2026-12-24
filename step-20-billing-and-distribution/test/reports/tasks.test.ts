import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasTestDb, seedCompany, setPlan } from "../db";
import { callTool, rpc, WITH_TASKS } from "../mcp";
import { addMember, signUp, tokenFor } from "../users";

/**
 * Step 14: the sales-report Workflow as an MCP task (the Tasks extension, SEP-2663), driven
 * through /mcp like a client would: the task handle, tasks/get mapped from the Workflow's
 * state, input_required with an elicitation form answered by tasks/update, cancellation that
 * terminates the Workflow run, the fallback for clients without Tasks, tenant isolation,
 * and a user removed while the task waits for them.
 */

type Task = {
  resultType: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string } }>;
  result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
  error?: { code: number; message: string };
};
type RpcError = { code: number; message: string; data?: unknown };

describe.skipIf(!hasTestDb)("sales reports as MCP tasks", () => {
  let alice: { id: string; email: string; orgId: string };
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    alice = await signUp("Task A");
    const bob = await signUp("Task B");
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    // Step 20: these tests build multi-year reports, a paid-plan feature.
    await setPlan(alice.orgId, "pro");
    await setPlan(bob.orgId, "pro");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
  });

  /** generate_sales_report from a client that supports Tasks: returns the task handle. */
  async function startTask(token: string, args: Record<string, unknown> = {}) {
    const body = await rpc("tools/call", { name: "generate_sales_report", arguments: args }, token, WITH_TASKS);
    expect(body.error, JSON.stringify(body.error)).toBeUndefined();
    return body.result as Task;
  }
  const getTask = async (taskId: string, token: string) => rpc("tasks/get", { taskId }, token, WITH_TASKS) as Promise<{ result?: Task; error?: RpcError }>;
  const cancelTask = async (taskId: string, token: string) => rpc("tasks/cancel", { taskId }, token, WITH_TASKS) as Promise<{ result?: unknown; error?: RpcError }>;
  const answer = async (taskId: string, token: string, response: unknown) =>
    rpc("tasks/update", { taskId, inputResponses: { confirm_report_size: response } }, token, WITH_TASKS) as Promise<{ result?: unknown; error?: RpcError }>;

  async function onlyInstance(introspector: Awaited<ReturnType<typeof introspectWorkflow>>) {
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    return instances[0]!;
  }

  it("returns a task handle at once, and tasks/get follows it to the finished report", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const task = await startTask(tokenA);
    expect(task).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: 3000 });
    expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);

    // Durably created before the answer: tasks/get resolves it straight away.
    const first = await getTask(task.taskId, tokenA);
    expect(first.error).toBeUndefined();
    expect(["working", "completed"]).toContain(first.result!.status);

    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "save report" });
    const done = (await getTask(task.taskId, tokenA)).result!;
    expect(done).toMatchObject({ resultType: "complete", taskId: task.taskId, status: "completed" });
    expect(done.result!.isError).toBe(false);
    expect(done.result!.structuredContent).toMatchObject({ run_id: task.taskId, status: "awaiting_approval" });
    const report = done.result!.structuredContent!.report as { orders: number };
    expect(report.orders).toBe(180);
    // Progress was recorded page by page: 180 orders are 2 pages of 100.
    expect(done.result!.structuredContent!.progress).toEqual({ pages_done: 2, pages_total: 2 });
  });

  it("falls back to a run_id for a client without Tasks, and the task methods refuse it", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const plain = await callTool("generate_sales_report", {}, tokenA);
    expect(plain.isError, JSON.stringify(plain.content)).toBeFalsy();
    expect(plain.structuredContent).toMatchObject({ status: "running" });
    const runId = plain.structuredContent!.run_id as string;
    await (await onlyInstance(introspector)).waitForStepResult({ name: "save report" });
    expect((await callTool("get_report_status", { run_id: runId }, tokenA)).structuredContent).toMatchObject({ status: "awaiting_approval" });

    // tasks/get from a client that didn't declare the extension: -32021 (sent with HTTP 400).
    await expect(rpc("tasks/get", { taskId: runId }, tokenA)).rejects.toThrow(/"code":-32021.*io\.modelcontextprotocol\/tasks/);
  });

  it("uses the two-call fallback for a multi-year report without Tasks", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const ask = await callTool("generate_sales_report", { from_year: 2024, to_year: 2025 }, tokenA);
    expect(ask.content[0]!.text).toMatch(/Nothing has started.*confirmed: true/s);
    expect(await introspector.get()).toHaveLength(0);

    const go = await callTool("generate_sales_report", { from_year: 2024, to_year: 2025, confirmed: true }, tokenA);
    expect(go.structuredContent).toMatchObject({ year: 2024, to_year: 2025, status: "running" });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "save report" });
  });

  it("asks to confirm a report longer than a year (input_required), then goes on after tasks/update", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const task = await startTask(tokenA, { from_year: 2024, to_year: 2025 });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "ask for confirmation" });

    const waiting = (await getTask(task.taskId, tokenA)).result!;
    expect(waiting.status).toBe("input_required");
    const request = waiting.inputRequests!.confirm_report_size!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toMatch(/2024 to 2025: 2 years and 180 orders/);

    expect((await answer(task.taskId, tokenA, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    await instance.waitForStepResult({ name: "save report" });
    const done = (await getTask(task.taskId, tokenA)).result!;
    expect(done.status).toBe("completed");
    expect(done.result!.structuredContent).toMatchObject({ year: 2024, to_year: 2025 });
  });

  it("cancels the task when the user declines", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const task = await startTask(tokenA, { from_year: 2024, to_year: 2025 });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "ask for confirmation" });
    await answer(task.taskId, tokenA, { action: "decline" });
    await instance.waitForStatus("complete");
    const cancelled = (await getTask(task.taskId, tokenA)).result!;
    expect(cancelled).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: you chose not to build this report." });
  });

  it("tasks/cancel terminates the Workflow run behind the task", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const task = await startTask(tokenA, { from_year: 2024, to_year: 2025 });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "ask for confirmation" });

    expect((await cancelTask(task.taskId, tokenA)).error).toBeUndefined();
    expect((await getTask(task.taskId, tokenA)).result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by you." });
    // The run itself is stopped, so nothing can publish later.
    await instance.waitForStatus("terminated");
    expect((await (await env.SALES_REPORT.get(task.taskId)).status()).status).toBe("terminated");
    // Answering a cancelled task changes nothing.
    expect((await answer(task.taskId, tokenA, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    expect((await getTask(task.taskId, tokenA)).result!.status).toBe("cancelled");
  });

  it("refuses a task ID from another company, and a colleague's task to a member", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    const task = await startTask(tokenA, { from_year: 2024, to_year: 2025 });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "ask for confirmation" });

    // Bob (an admin, of another company) gets exactly what a made-up ID gets.
    const madeUp = await getTask(crypto.randomUUID(), tokenB);
    for (const result of [await getTask(task.taskId, tokenB), await cancelTask(task.taskId, tokenB), await answer(task.taskId, tokenB, { action: "accept", content: { confirm: true } })]) {
      expect(result.error).toEqual(madeUp.error);
      expect(result.error!.code).toBe(-32602);
    }
    // Carol is a member of Alice's company, but the task isn't hers and she isn't an admin.
    const carol = await signUp("Task member");
    await addMember(alice.orgId, carol.id, "member");
    const tokenC = await tokenFor(carol, alice.orgId);
    expect((await cancelTask(task.taskId, tokenC)).error!.code).toBe(-32602);
    expect((await answer(task.taskId, tokenC, { action: "accept", content: { confirm: true } })).error!.code).toBe(-32602);
    // An admin of the same company may look and cancel, but only the starter may answer.
    const dave = await signUp("Task admin");
    await addMember(alice.orgId, dave.id, "admin");
    const tokenD = await tokenFor(dave, alice.orgId);
    expect((await getTask(task.taskId, tokenD)).result!.status).toBe("input_required");
    expect((await answer(task.taskId, tokenD, { action: "accept", content: { confirm: true } })).error!.code).toBe(-32602);
    expect((await getTask(task.taskId, tokenA)).result!.status).toBe("input_required");
    expect((await cancelTask(task.taskId, tokenD)).error).toBeUndefined();
    expect((await getTask(task.taskId, tokenA)).result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by an admin of the company." });
  });

  it("cancels instead of continuing when the user is removed while the task waits for them", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORT);
    // The confirmation check fails once and retries 5 seconds later; Erin is removed from
    // the company in that window, after she answered but before her answer is acted on.
    await introspector.modifyAll(async (m) => {
      await m.mockStepError({ name: "check confirmation" }, new Error("D1 timeout"), 1);
    });
    const erin = await signUp("Task removed");
    await addMember(alice.orgId, erin.id, "member");
    const tokenE = await tokenFor(erin, alice.orgId);

    const task = await startTask(tokenE, { from_year: 2024, to_year: 2025 });
    const instance = await onlyInstance(introspector);
    await instance.waitForStepResult({ name: "ask for confirmation" });
    expect((await answer(task.taskId, tokenE, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(erin.id, alice.orgId).run();

    await instance.waitForStatus("complete");
    // Alice (an admin of the company) sees why it stopped; no report was built.
    const ended = (await getTask(task.taskId, tokenA)).result!;
    expect(ended).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: the person who started the report is no longer a member of the company." });
    // Erin herself is turned away before any tool or task method runs.
    await expect(rpc("tasks/get", { taskId: task.taskId }, tokenE, WITH_TASKS)).rejects.toThrow(/HTTP 403/);
  }, 30_000);

  it("advertises the Tasks extension and links both report tools to the TaskStatus widget", async () => {
    const discover = (await rpc("server/discover", {}, tokenA)).result as { capabilities: { extensions?: Record<string, unknown> } };
    expect(discover.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
    const { tools } = (await rpc("tools/list", {}, tokenA)).result as { tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] };
    const uri = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;
    expect(uri("generate_sales_report")).toBe("ui://stockroom/v3/report-status.html");
    expect(uri("get_report_status")).toBe("ui://stockroom/v3/report-status.html");
  });
});
