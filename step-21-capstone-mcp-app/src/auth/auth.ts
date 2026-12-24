import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { env } from "cloudflare:workers";
import { fetchClientMetadata } from "./cimd-fetch";

/**
 * Better Auth: the OAuth 2.1 authorization server for this MCP server.
 *
 * Claude and ChatGPT find it through the discovery documents under /.well-known/,
 * send the user to /login, and get back an access token (a signed JWT) that they
 * send on every /mcp request. Auth data (users, sessions, companies, OAuth clients
 * and keys) lives in D1. Business data (inventory) lives in Neon Postgres.
 *
 * Created once per Worker instance. It holds only configuration, never request data.
 */

/** The public origin of this Worker, such as https://learn-mcp-step-21.<you>.workers.dev */
const baseURL = env.BETTER_AUTH_URL;

/** The authorization server's issuer: Better Auth lives under /api/auth. */
export const ISSUER = `${baseURL}/api/auth`;

/** The MCP endpoint is the "protected resource". Tokens are issued for this exact URL. */
export const MCP_RESOURCE = `${baseURL}/mcp`;

export const auth = betterAuth({
  baseURL,
  // Signs session cookies and the OAuth query that travels through the login page.
  // A long random value, set with `cf workers secrets update BETTER_AUTH_SECRET`.
  secret: env.BETTER_AUTH_SECRET,
  // Better Auth talks to D1 directly. D1 holds auth data only.
  database: env.AUTH_DB,

  // Email and password is the simplest sign-in that needs no third-party app.
  // There is no email sender yet, so addresses are not verified (see NOTES.md).
  emailAndPassword: { enabled: true, minPasswordLength: 10 },

  databaseHooks: {
    user: {
      create: {
        // Every new user gets a personal company and is its admin, so every
        // request always has a company (tenant) to belong to.
        after: async (user) => {
          await auth.api.createOrganization({
            body: {
              name: `${user.name || user.email}'s company`,
              slug: `personal-${user.id.toLowerCase()}`,
              userId: user.id,
            },
          });
        },
      },
    },
  },

  plugins: [
    // Companies (tenants) and roles. The creator of a company is its admin.
    // requireEmailVerificationOnInvitation: an invitation is accepted only by a signed-in
    // user whose email matches it AND is verified. The server sends no email, so the
    // operator verifies an address by hand (see TENANCY.md, "Limits").
    organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

    // Access tokens are JWTs signed with keys published at /api/auth/jwks,
    // so /mcp can verify them without a database call. Their issuer is the same
    // as the one in the discovery metadata, so clients and /mcp agree on it.
    jwt({ jwt: { issuer: ISSUER } }),

    // The OAuth server for MCP clients (it is the OAuth provider, so no separate
    // oauthProvider() plugin). It serves the discovery metadata and binds every
    // token to MCP_RESOURCE, so a token for another server is refused here.
    mcp({
      resource: MCP_RESOURCE,
      loginPage: "/login",
      consentPage: "/consent",
      scopes: ["openid", "profile", "email", "offline_access", "inventory"],
      // After sign-in and before consent: choose the company this connection acts for.
      postLogin: {
        page: "/select-company",
        // Ask only when the user belongs to more than one company.
        shouldRedirect: async ({ user, session, isContinuation }) => {
          if (isContinuation) return !(session as ActiveCompany).activeOrganizationId;
          const row = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?")
            .bind(user.id)
            .first<{ n: number }>();
          return (row?.n ?? 0) > 1;
        },
        // The chosen company is stored with the consent and copied into the token.
        consentReferenceId: async ({ user, session }) => {
          const orgId = await companyForConnection(user.id, session as ActiveCompany);
          if (!orgId) throw new Error("This account belongs to no company, so it can't connect.");
          return orgId;
        },
      },
      // No one may register, change or delete OAuth clients through the API. By default
      // any signed-in user could. Clients arrive only through Client ID Metadata Documents.
      clientPrivileges: () => false,
      // The company goes into the access token as org_id. The ROLE does not: it is
      // looked up on every request, so a removal or demotion takes effect at once.
      customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
    }),

    // Client ID Metadata Documents (the 2026-07-28 spec's preferred registration):
    // a client's ID is the URL of a JSON document describing it, which we fetch.
    // Dynamic Client Registration stays off.
    cimd({
      fetchClientMetadataResource: fetchClientMetadata,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});

export type Auth = typeof auth;

type ActiveCompany = { activeOrganizationId?: string | null };

/**
 * The company a new connection acts for: the one picked on /select-company (the
 * session's active company), or else the user's only (oldest) company. A brand-new
 * user's session starts before their personal company exists, hence the fallback.
 */
async function companyForConnection(userId: string, session: ActiveCompany): Promise<string | null> {
  if (session.activeOrganizationId) {
    // Trust the active company only if the user is still a member of it.
    const member = await env.AUTH_DB.prepare("SELECT 1 AS ok FROM member WHERE userId = ? AND organizationId = ?")
      .bind(userId, session.activeOrganizationId)
      .first();
    if (member) return session.activeOrganizationId;
  }
  const row = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1",
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}
