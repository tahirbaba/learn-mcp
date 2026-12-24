import { env } from "cloudflare:workers";
import { auth, MCP_RESOURCE } from "../src/auth/auth";

let counter = 0;

export type TestUser = { id: string; email: string; orgId: string };

/** Signs up a new user. The sign-up hook also creates their personal company (as admin). */
export async function signUp(name = "Test User"): Promise<TestUser> {
  const email = `user${Date.now()}-${counter++}@example.com`;
  const { user } = await auth.api.signUpEmail({ body: { name, email, password: "a-long-test-password" } });
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(user.id)
    .first<{ organizationId: string }>();
  if (!row) throw new Error("sign-up did not create a personal company");
  return { id: user.id, email, orgId: row.organizationId };
}

/** Adds a user to a company with a role, the way an accepted invitation would. */
export async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

/**
 * An access token like the one the OAuth flow issues: signed with this server's keys,
 * for this server's /mcp, carrying the user (sub), company (org_id) and client (azp).
 */
export async function tokenFor(user: { id: string }, orgId: string, overrides: Record<string, unknown> = {}) {
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: user.id,
        org_id: orgId,
        azp: "https://client.example/oauth/client.json",
        aud: MCP_RESOURCE,
        scope: "openid inventory",
        ...overrides,
      },
    },
  });
  return token;
}
