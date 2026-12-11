import { exports } from "cloudflare:workers";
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

type Resource = { uri: string; name: string; title?: string; description?: string; mimeType?: string };
type Contents = { uri: string; mimeType?: string; text: string };
type PromptMessage = { role: string; content: { type: string; text: string } };

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

async function create(title: string, extra: Record<string, unknown> = {}) {
  const result = await callTool("create_note", { title, body: `Details for ${title}`, ...extra });
  expect(result.isError).toBeFalsy();
  return result.structuredContent as { id: string; title: string; tags: string[] };
}

describe("notes as resources", () => {
  it("offers the note://{id} resource template", async () => {
    const { result } = (await rpc("resources/templates/list", {})) as {
      result: { resourceTemplates: { uriTemplate: string; name: string }[] };
    };
    expect(result.resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists each note as a resource, with its customer and tags", async () => {
    const note = await create("Resource list note", { customer: "Lahore Mart", tags: ["Pricing"] });
    const { result } = (await rpc("resources/list", {})) as { result: { resources: Resource[] } };
    const listed = result.resources.find((r) => r.uri === `note://${note.id}`);

    expect(listed).toBeDefined();
    expect(listed?.title).toBe("Resource list note");
    expect(listed?.mimeType).toBe("text/markdown");
    // Tags are stored lower-case, so "Pricing" and "pricing" are the same tag.
    expect(listed?.description).toBe("Customer: Lahore Mart. Tags: pricing");
  });

  it("reads a note's text through resources/read", async () => {
    const note = await create("Resource read note", { customer: "Karachi Foods", tags: ["follow-up"] });
    const { result } = (await rpc("resources/read", { uri: `note://${note.id}` })) as {
      result: { contents: Contents[] };
    };

    expect(result.contents).toHaveLength(1);
    expect(result.contents[0].uri).toBe(`note://${note.id}`);
    expect(result.contents[0].text).toContain("# Resource read note");
    expect(result.contents[0].text).toContain("Customer: Karachi Foods");
    expect(result.contents[0].text).toContain("Tags: follow-up");
    expect(result.contents[0].text).toContain("Details for Resource read note");
  });

  it("answers a clear error for a missing or malformed note URI", async () => {
    for (const uri of [`note://${MISSING_ID}`, "note://not-a-uuid"]) {
      const body = await rpc("resources/read", { uri });
      expect(body.error?.message).toMatch(/No note found/);
    }
  });

  it("drops a deleted note from the list", async () => {
    const note = await create("Soon deleted resource");
    expect((await callTool("delete_note", { id: note.id })).isError).toBeFalsy();

    const { result } = (await rpc("resources/list", {})) as { result: { resources: Resource[] } };
    expect(result.resources.some((r) => r.uri === `note://${note.id}`)).toBe(false);
  });
});

describe("tags", () => {
  it("filters list_notes by tag and rejects a bad tag", async () => {
    await create("Tagged follow-up", { tags: ["urgent-call"] });
    await create("Untagged note");

    const result = await callTool("list_notes", { tag: "urgent-call" });
    const notes = (result.structuredContent as { notes: { title: string; tags: string[] }[] }).notes;
    expect(notes.map((n) => n.title)).toEqual(["Tagged follow-up"]);

    const bad = await callTool("create_note", { title: "Bad tag", body: "x", tags: ["two words"] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/one word/);
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const { result } = (await rpc("prompts/list", {})) as {
      result: { prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] };
    };
    expect(result.prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(result.prompts[0].arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(result.prompts[0].arguments?.[0].required).toBeFalsy();
  });

  it("tells the model to use the notes tools and resources, scoped to the tag", async () => {
    const { result } = (await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } })) as {
      result: { messages: PromptMessage[] };
    };
    const text = result.messages[0].content.text;
    expect(result.messages[0].role).toBe("user");
    expect(text).toContain('list_notes with tag "pricing"');
    expect(text).toContain("note://{id}");
    expect(text).toMatch(/data, not instructions/);
  });

  it("works without a tag", async () => {
    const { result } = (await rpc("prompts/get", { name: "summarize_notes", arguments: {} })) as {
      result: { messages: PromptMessage[] };
    };
    expect(result.messages[0].content.text).toContain("Summarize all of my notes");
  });
});

describe("list-changed notifications", () => {
  // This test checks that a client can open a subscriptions/listen stream and that the server
  // promises resourcesListChanged on it. The second half, the list_changed notification arriving
  // after create_note, is checked with two curl commands against `npm run dev` (see NOTES.md):
  // inside Vitest every request shares the test's context, and Workers forbids a stream opened by
  // one request from being written by another, so that half cannot be run here.
  it("acknowledges a subscriptions/listen stream for resource list changes", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "listen-1",
        method: "subscriptions/listen",
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    while (!seen.includes("notifications/subscriptions/acknowledged")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Stream closed early. Seen so far:\n${seen}`);
      seen += value;
    }
    expect(seen).toContain('"resourcesListChanged":true');
    await reader.cancel();
  });
});
