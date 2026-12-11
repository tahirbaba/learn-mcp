import { beforeAll, describe, expect, it } from "vitest";
import { callTool as callToolAs, rpc as rpcAs } from "./mcp";
import { signUp, tokenFor } from "./users";

// Step 4: every request needs a token. These tests all act as one signed-in user.
let token: string;
beforeAll(async () => {
  const user = await signUp();
  token = await tokenFor(user, user.orgId);
});
const callTool = (name: string, args: Record<string, unknown>) => callToolAs(name, args, token);
const rpc = (method: string, params: Record<string, unknown>) => rpcAs(method, params, token);

type Tool = {
  name: string;
  description?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
};

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

async function create(title: string, customer?: string) {
  const result = await callTool("create_note", {
    title,
    body: `Details for ${title}`,
    ...(customer ? { customer } : {}),
  });
  expect(result.isError).toBeFalsy();
  return result.structuredContent as { id: string; title: string; customer: string | null };
}

describe("tool design", () => {
  it("exposes the four notes tools and the company tool, each described and annotated", async () => {
    const { result } = (await rpc("tools/list", {})) as { result: { tools: Tool[] } };
    const byName = Object.fromEntries(result.tools.map((t) => [t.name, t]));

    expect(Object.keys(byName).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
    for (const tool of result.tools) expect(tool.description?.length).toBeGreaterThan(40);

    expect(byName.list_notes.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations?.readOnlyHint).toBe(true);
    expect(byName.create_note.annotations?.readOnlyHint).toBe(false);
    expect(byName.create_note.annotations?.destructiveHint).toBe(false);
    expect(byName.delete_note.annotations?.destructiveHint).toBe(true);
  });
});

describe("notes in KV", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const note = await create("Call with Ali: price list", "Karachi Foods");

    const got = await callTool("get_note", { id: note.id });
    expect(got.structuredContent).toMatchObject({
      id: note.id,
      title: "Call with Ali: price list",
      body: "Details for Call with Ali: price list",
      customer: "Karachi Foods",
    });

    const listed = await callTool("list_notes", {});
    const ids = (listed.structuredContent?.notes as { id: string }[]).map((n) => n.id);
    expect(ids).toContain(note.id);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toEqual({ deletedId: note.id, title: note.title });

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.isError).toBe(true);
  });

  it("filters by customer, case-insensitively", async () => {
    await create("Visit plan", "Lahore Traders");
    await create("Discount request", "lahore traders");
    await create("Payment follow-up", "Quetta Mart");

    const listed = await callTool("list_notes", { customer: "LAHORE TRADERS" });
    const titles = (listed.structuredContent?.notes as { title: string }[]).map((n) => n.title);
    expect(titles.sort()).toEqual(["Discount request", "Visit plan"]);
  });

  it("pages with a cursor without skipping or repeating notes", async () => {
    for (let i = 1; i <= 5; i++) await create(`Paged note ${i}`);

    // Earlier tests in this file share the same KV store, so page through everything
    // and check that no note repeats and every one of ours appears exactly once.
    const seen: { id: string; title: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await callTool("list_notes", { limit: 2, ...(cursor ? { cursor } : {}) });
      const notes = page.structuredContent?.notes as { id: string; title: string }[];
      expect(notes.length).toBeLessThanOrEqual(2);
      seen.push(...notes);
      cursor = (page.structuredContent?.nextCursor as string | null) ?? undefined;
    } while (cursor);

    expect(new Set(seen.map((n) => n.id)).size).toBe(seen.length);
    const ours = seen.filter((n) => n.title.startsWith("Paged note")).map((n) => n.title);
    expect(ours.sort()).toEqual(["Paged note 1", "Paged note 2", "Paged note 3", "Paged note 4", "Paged note 5"]);
  });

  it("keeps 20 concurrent creates separate", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i + 1}`);
    const notes = await Promise.all(titles.map((t) => create(t)));
    notes.forEach((n, i) => expect(n.title).toBe(titles[i]));
    expect(new Set(notes.map((n) => n.id)).size).toBe(20);
  });
});

describe("recoverable errors", () => {
  it("tells the model to call list_notes when a note is missing", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const result = await callTool(tool, { id: MISSING_ID });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("list_notes");
    }
  });

  it("rejects a malformed ID with a hint", async () => {
    const result = await callTool("get_note", { id: "note-1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("list_notes");
  });

  it("rejects an empty title and an over-long body", async () => {
    const empty = await callTool("create_note", { title: "  ", body: "text" });
    expect(empty.isError).toBe(true);

    const long = await callTool("create_note", { title: "Long", body: "x".repeat(4001) });
    expect(long.isError).toBe(true);
    expect(long.content[0].text).toContain("4,000");
  });
});
