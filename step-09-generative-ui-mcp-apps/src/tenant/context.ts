import { env } from "cloudflare:workers";

/**
 * The tenant context: who is calling, for which company, with what rights, and where
 * that company's data lives. Resolved ONCE per /mcp request, from the verified access
 * token plus a fresh database lookup, and handed to every tool.
 *
 * - userId: the token's `sub`.
 * - orgId:  the token's `org_id`, chosen when the user connected. A token speaks for one
 *           company for its whole life; no tool argument can change it.
 * - role:   NOT from the token. Read from the membership table on every request, so a
 *           removed member or a demoted admin loses access on their next call.
 * - tier:   where the company's data lives ("shared" tables with row-level security, or
 *           a "dedicated" database), from the tenant table. Tools never look at it: only
 *           the tenant router (src/tenant/db.ts) does.
 */
export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

/** The Hyperdrive bindings a company's data may live behind. Anything else fails closed. */
export const DATABASE_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];

export type TenantContext = {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Which Hyperdrive binding holds this company's business data. */
  database: DatabaseBinding;
  /** The OAuth client (Claude, ChatGPT, ...) that holds the token. */
  clientId: string;
  /** One ID per request, for logs and for the envelope of any background work it starts. */
  requestId: string;
};

/** The parts of the verified JWT we use. */
export type AccessTokenClaims = { sub?: unknown; org_id?: unknown; azp?: unknown };

/**
 * Turns verified token claims into a TenantContext, or null if the user is no longer a
 * member of the company in the token (removed since they connected), or the company's
 * database setting is not one this server knows.
 */
export async function resolveTenant(claims: AccessTokenClaims): Promise<TenantContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
  const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
  if (!userId || !orgId) return null;

  // Membership and tier in one query. No tenant row means the default: shared tables.
  const row = await env.AUTH_DB.prepare(
    `SELECT m.role AS role, t.tier AS tier, t.databaseBinding AS databaseBinding
       FROM member m LEFT JOIN tenant t ON t.organizationId = m.organizationId
      WHERE m.userId = ? AND m.organizationId = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; databaseBinding: string | null }>();
  if (!row) return null;

  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  const database = (row.databaseBinding ?? "HYPERDRIVE") as DatabaseBinding;
  if (!DATABASE_BINDINGS.includes(database)) return null;
  if (tier === "shared" && database !== "HYPERDRIVE") return null;

  return { orgId, userId, role: toRole(row.role), tier, database, clientId, requestId: crypto.randomUUID() };
}

/**
 * Better Auth's organization plugin knows owner, admin and member (a member can hold
 * several, comma-separated). This server has two: admin (owner or admin) and member.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin") ? "admin" : "member";
}
