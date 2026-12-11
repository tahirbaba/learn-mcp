import { exports } from "cloudflare:workers";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./mcp";
import { seedCompany } from "./db";
import { addMember, signUp, tokenFor } from "./users";

async function get(path: string) {
  return exports.default.fetch(`http://localhost${path}`, { headers: { host: "localhost" } });
}

describe("discovery and the 401 challenge", () => {
  it("refuses /mcp without a token, pointing the client at the resource metadata", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource/);
  });

  it("serves protected resource metadata that names /mcp and its authorization server", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers.length).toBe(1);
  });

  it("serves authorization server metadata with PKCE and Client ID Metadata Documents", async () => {
    const issuer = new URL((await (await get("/.well-known/oauth-protected-resource/mcp")).json() as { authorization_servers: string[] }).authorization_servers[0]);
    const response = await get(`/.well-known/oauth-authorization-server${issuer.pathname === "/" ? "" : issuer.pathname}`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    // Dynamic Client Registration stays off: CIMD is the way in.
    expect(metadata.registration_endpoint).toBeUndefined();
  });

  it("rejects a token issued for a different server", async () => {
    const user = await signUp();
    const token = await tokenFor(user, user.orgId, { aud: "https://some-other-server.example/mcp" });
    await expect(rpc("tools/list", {}, token)).rejects.toThrow(/HTTP 401/);
  });

  it("serves the sign-in pages", async () => {
    for (const path of ["/login", "/select-company", "/consent?client_id=x&scope=sales"]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
    }
  });
});

describe("identity in tools", () => {
  it("gives each new user a personal company where they are admin", async () => {
    const user = await signUp("Ayesha");
    const result = await callTool("list_company_members", {}, await tokenFor(user, user.orgId));
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      members: [expect.objectContaining({ email: user.email, role: "admin" })],
    });
  });

  it("refuses the admin-only tool to a member with a 403-style error", async () => {
    const admin = await signUp("Admin");
    const member = await signUp("Member");
    await addMember(admin.orgId, member.id, "member");

    const result = await callTool("list_company_members", {}, await tokenFor(member, admin.orgId));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden/);
  });

  it("checks the role on every request, so a demotion counts at once", async () => {
    const owner = await signUp("Owner");
    const helper = await signUp("Helper");
    await addMember(owner.orgId, helper.id, "admin");
    const token = await tokenFor(helper, owner.orgId);
    expect((await callTool("list_company_members", {}, token)).isError).toBeFalsy();

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(helper.id, owner.orgId)
      .run();
    // Same token, next call: now refused.
    expect((await callTool("list_company_members", {}, token)).isError).toBe(true);
  });

  it("refuses a removed member, even with a token that hasn't expired", async () => {
    const owner = await signUp("Owner");
    const leaver = await signUp("Leaver");
    await addMember(owner.orgId, leaver.id, "member");
    const token = await tokenFor(leaver, owner.orgId);

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
      .bind(leaver.id, owner.orgId)
      .run();
    await expect(rpc("tools/list", {}, token)).rejects.toThrow(/HTTP 403/);
  });

  it("refuses a token for a company the user never belonged to", async () => {
    const outsider = await signUp("Outsider");
    const other = await signUp("Other");
    await expect(rpc("tools/list", {}, await tokenFor(outsider, other.orgId))).rejects.toThrow(/HTTP 403/);
  });
});

describe("sales data is per company", () => {
  it.skipIf(!env.DATABASE_URL)("one company never sees another company's sales", async () => {
    const alice = await signUp("Alice");
    const bob = await signUp("Bob");
    await seedCompany(alice.orgId);
    const ask = { question: "average_order_value", year: 2025 };

    const aliceAnswer = await callTool("answer_business_question", ask, await tokenFor(alice, alice.orgId));
    const bobAnswer = await callTool("answer_business_question", ask, await tokenFor(bob, bob.orgId));
    expect((aliceAnswer.structuredContent as { rows: { orders: number }[] }).rows[0].orders).toBe(180);
    expect((bobAnswer.structuredContent as { rows: { orders: number }[] }).rows[0].orders).toBe(0);
  });

  it.skipIf(!env.DATABASE_URL)("uses the company in the token, even for a member of several companies", async () => {
    const owner = await signUp("Owner");
    const rep = await signUp("Rep");
    await addMember(owner.orgId, rep.id, "member");
    await seedCompany(owner.orgId);

    const inOwners = await callTool("answer_business_question", { question: "top_products", limit: 3 }, await tokenFor(rep, owner.orgId));
    const inPersonal = await callTool("answer_business_question", { question: "top_products", limit: 3 }, await tokenFor(rep, rep.orgId));
    expect((inOwners.structuredContent as { rows: unknown[] }).rows).toHaveLength(3);
    expect((inPersonal.structuredContent as { rows: unknown[] }).rows).toEqual([]);
  });

  it("offers no tool that takes a company, a user or SQL as input", async () => {
    const user = await signUp();
    const list = (await rpc("tools/list", {}, await tokenFor(user, user.orgId))).result as {
      tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    for (const tool of list.tools) {
      const inputs = Object.keys(tool.inputSchema.properties ?? {});
      expect(inputs.filter((k) => /org|company|tenant|user|sql|query|table/i.test(k)), tool.name).toEqual([]);
    }
  });
});
