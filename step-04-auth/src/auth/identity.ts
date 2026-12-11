import { env } from "cloudflare:workers";

/**
 * Who is calling, resolved once per /mcp request from the verified access token.
 *
 * - userId comes from the token's `sub` claim.
 * - orgId (the company) comes from the token's `org_id` claim, chosen when the user
 *   connected. It never comes from a tool argument, so no one can ask for another
 *   company's data by typing its ID.
 * - role is NOT taken from the token. It is looked up in D1 on every request, so if
 *   someone is removed from the company or demoted, it takes effect on their next call.
 */
export type Role = "admin" | "member";

export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
  /** The OAuth client (Claude, ChatGPT, ...) that holds the token. */
  clientId: string;
};

/** The parts of the verified JWT we use. */
export type AccessTokenClaims = { sub?: unknown; org_id?: unknown; azp?: unknown };

/**
 * Turns verified token claims into an Identity, or null if the user is no longer a
 * member of the company in the token (removed since they connected).
 */
export async function resolveIdentity(claims: AccessTokenClaims): Promise<Identity | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
  const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
  if (!userId || !orgId) return null;

  const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;

  return { userId, orgId, role: toRole(row.role), clientId };
}

/**
 * Better Auth's organization plugin knows owner, admin and member (a member can hold
 * several, comma-separated). This server has two: admin (owner or admin) and member.
 */
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin") ? "admin" : "member";
}
