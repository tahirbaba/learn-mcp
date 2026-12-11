/**
 * Step 06: Stockroom's sales MCP server: sign-in in D1, business data in Neon Postgres,
 * reached through Hyperdrive as a least-privilege role, with row-level security.
 *
 * Routes:
 * - /mcp                    The MCP server. Needs a valid access token (else 401 with
 *                           discovery info, so the client starts the sign-in).
 * - /.well-known/...        OAuth discovery documents (served by Better Auth).
 * - /api/auth/...           Better Auth: sign-in, OAuth authorize/token, JWKS.
 * - /login, /select-company, /consent   The sign-in pages.
 *
 * Same shape as before: the MCP handler is created once at module level, and the
 * factory builds a fresh McpServer for every request, now for one verified identity.
 */
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { auth, ISSUER, MCP_RESOURCE } from "./auth/auth";
import { type Identity, resolveIdentity } from "./auth/identity";
import { consentPage, loginPage, selectCompanyPage } from "./auth/pages";
import { registerCompanyTools } from "./company/tools";
import { registerOrderTools } from "./orders/tools";
import { registerSalesTools } from "./sales/tools";

/**
 * Builds a brand-new MCP server for one request and one identity. The identity
 * arrives through the SDK's authInfo, which only /mcp's auth check below sets.
 */
export function buildServer(ctx: McpRequestContext): McpServer {
  const identity = ctx.authInfo?.extra?.identity as Identity | undefined;
  // Defence in depth: /mcp never reaches here without an identity.
  if (!identity) throw new Error("No verified identity for this MCP request.");

  const server = new McpServer({ name: "stockroom-sales", title: "Stockroom Sales", version: "6.0.0" });
  // The company comes only from the verified token. Every query is filtered by it and
  // runs in forTenant, which sets it for row-level security too.
  registerSalesTools(server, identity.orgId);
  registerOrderTools(server, identity.orgId);
  registerCompanyTools(server, identity);
  return server;
}

// Created once at module level. It holds no request data: only the factory and options.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

/**
 * /mcp: Better Auth verifies the bearer token (signature, issuer, audience = this
 * server's /mcp URL, expiry). Then we look up the user's CURRENT membership and role.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const identity = await resolveIdentity(claims);
    if (!identity) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message:
              "Forbidden: you are not a member of the company this connection was made for. Reconnect the server to choose a company you belong to.",
          },
        },
        { status: 403 },
      );
    }
    return mcpHandler.fetch(request, {
      authInfo: {
        token: "verified", // the raw token isn't needed downstream, so it isn't passed on
        clientId: identity.clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(MCP_RESOURCE),
        extra: { identity },
      },
    });
  },
  { resource: MCP_RESOURCE, issuer: ISSUER },
);

export default {
  async fetch(request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/mcp") return protectedMcp(request);
    if (path.startsWith("/api/auth/") || path.startsWith("/.well-known/")) return auth.handler(request);
    if (request.method === "GET") {
      if (path === "/login") return loginPage();
      if (path === "/select-company") return selectCompanyPage();
      if (path === "/consent") return consentPage(url);
      if (path === "/") {
        return new Response(
          "Stockroom MCP server (step 06: production sales data on Neon). Connect your MCP client to /mcp.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
