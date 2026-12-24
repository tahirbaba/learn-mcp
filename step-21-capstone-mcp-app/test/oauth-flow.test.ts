import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth";
import { callTool } from "./mcp";

/**
 * The whole sign-in, the way Claude or ChatGPT does it, with no shortcuts:
 * authorize -> /login -> sign up -> /consent -> allow -> code -> token -> /mcp.
 */
const REDIRECT_URI = "https://client.example/callback";

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function send(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost");
  headers.set("origin", "http://localhost");
  if (init.cookie) headers.set("cookie", init.cookie);
  return exports.default.fetch(new URL(path, "http://localhost").href, { ...init, headers, redirect: "manual" });
}

/** Query string of a URL (absolute or relative), without the "?". */
const queryOf = (url: string) => new URL(url, "http://localhost").search.slice(1);

describe("the full OAuth sign-in flow", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses to register OAuth clients through the API", async () => {
    const user = await auth.api.signUpEmail({
      body: { name: "Sneaky", email: `sneaky${Date.now()}@example.com`, password: "a-long-test-password" },
      returnHeaders: true,
    });
    const cookie = user.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const response = await send("/api/auth/oauth2/create-client", {
      method: "POST",
      cookie,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
    });
    expect(response.status).toBe(401);
  });

  it("signs a new user in and gives a token that works on /mcp for their own company", async () => {
    // The client identifies itself with a Client ID Metadata Document: its client_id
    // is the URL of a JSON file about it. Tests can't reach the internet, so fetch is
    // stubbed to serve that one document; everything else in Better Auth is real.
    const clientId = `https://client.example/oauth/client-${Date.now()}.json`;
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url !== clientId) return realFetch(input, init);
      return Response.json(
        {
          client_id: clientId,
          client_name: "Test MCP client",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        { headers: { "cache-control": "max-age=300" } },
      );
    });

    // 1. The client sends the user to /authorize, with PKCE and the resource it wants.
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid inventory offline_access",
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "http://localhost/mcp",
    });
    const toLogin = await send(`/api/auth/oauth2/authorize?${authorize}`);
    expect(toLogin.status).toBe(302);
    const loginUrl = toLogin.headers.get("location")!;
    expect(new URL(loginUrl, "http://localhost").pathname, loginUrl).toBe("/login");

    // 2. On /login the user creates an account. The page sends the signed OAuth query back.
    const signUp = await send("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        name: "Flow User",
        email: `flow${Date.now()}@example.com`,
        password: "a-long-test-password",
        oauth_query: queryOf(loginUrl),
      }),
    });
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const afterLogin = (await signUp.json()) as { url: string };
    // One company only, so no company picker: straight to consent.
    expect(new URL(afterLogin.url, "http://localhost").pathname).toBe("/consent");

    // 3. The user allows access on /consent.
    const consent = await send("/api/auth/oauth2/consent", {
      method: "POST",
      cookie,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ accept: true, oauth_query: queryOf(afterLogin.url) }),
    });
    expect(consent.status).toBe(200);
    const back = new URL(((await consent.json()) as { url: string }).url);
    expect(back.origin + back.pathname).toBe(REDIRECT_URI);
    expect(back.searchParams.get("state")).toBe("state-123");
    const code = back.searchParams.get("code")!;

    // 4. The client trades the code (and the PKCE verifier) for tokens.
    const tokenResponse = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        resource: "http://localhost/mcp",
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token?: string };
    const claims = JSON.parse(atob(tokens.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.aud).toContain("http://localhost/mcp");
    expect(typeof claims.org_id).toBe("string");
    expect(tokens.refresh_token).toBeTruthy();

    // Better Auth fetched the client's document through our fetcher.
    expect(fetchSpy).toHaveBeenCalled();

    // 5. The token works on /mcp, as the admin of the user's personal company.
    const members = await callTool("list_company_members", {}, tokens.access_token);
    expect(members.isError).toBeFalsy();
    expect((members.structuredContent as { members: { name: string; role: string }[] }).members).toEqual([
      expect.objectContaining({ name: "Flow User", role: "admin" }),
    ]);
  });
});
