/**
 * Stockroom Inventory: the capstone. A multi-tenant MCP app that small distributors and
 * retailers use, from Claude or ChatGPT, to keep track of stock, suppliers and purchase
 * orders.
 *
 * Core (every capstone has these):
 *   - inventory tools: stock levels, products, stock movements, suppliers, purchase orders
 *     (src/inventory/), each with a tight Zod schema and correct annotations
 *   - sign-in and roles: Better Auth with companies; a company admin is a MANAGER (approves
 *     purchase orders, adds suppliers, changes settings), a member is STAFF
 *   - tenant isolation: the company comes only from the verified token; row-level security
 *     on every business table; a shared tier and a dedicated database (src/tenant/)
 *   - widgets: stock table, reorder form, purchase-order card, KPI dashboard (widgets/)
 *   - security: confirmations for destructive tools, an audit log, outsider text marked
 *     as data (SECURITY.md)
 *   - tests, evals and logs; staging and CI/CD
 *
 * Extras (chosen and justified in NOTES.md):
 *   1. Skills over MCP (step 10): a shared weekly-reorder-review skill and each company's
 *      own playbook (reorder rules and approvers).
 *   2. Durable Objects (step 11): a draft purchase order built over a conversation, and a
 *      per-user write rate limit.
 *
 * Routes:
 * - /mcp                    The MCP server. Needs a valid access token (else 401 with
 *                           discovery info, so the client starts the sign-in).
 * - /.well-known/...        OAuth discovery documents (served by Better Auth).
 * - /api/auth/...           Better Auth: sign-in, OAuth authorize/token, JWKS.
 * - /login, /select-company, /consent   The sign-in pages.
 * - /accept-invitation      Where an invited person accepts an invitation.
 *
 * The MCP handler is created once at module level, and the factory builds a fresh
 * McpServer for every request, for one tenant context.
 */
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { auth, ISSUER, MCP_RESOURCE } from "./auth/auth";
import { acceptInvitationPage, consentPage, loginPage, selectCompanyPage } from "./auth/pages";
import { registerCompanyTools } from "./company/tools";
import { registerDashboardTool } from "./inventory/dashboard";
import { registerPurchaseOrderTools } from "./inventory/po-tools";
import { registerStockTools } from "./inventory/stock-tools";
import { auditTools } from "./security/audit";
import { confirmCodec } from "./security/confirm";
import { skillsFor } from "./skills/skills";
import { registerPlaybookTools } from "./skills/tools";
import { registerDraftTools } from "./state/draft-tools";
import { resolveTenant, type TenantContext } from "./tenant/context";
import { registerWidgets } from "./widgets/resources";

/**
 * Builds a brand-new MCP server for one request and one tenant context. The context
 * arrives through the SDK's authInfo, which only /mcp's auth check below sets.
 */
export function buildServer(request: McpRequestContext): McpServer {
  const tenant = request.authInfo?.extra?.tenant as TenantContext | undefined;
  // Defence in depth: /mcp never reaches here without a tenant context.
  if (!tenant) throw new Error("No tenant context for this MCP request.");

  // requestState from a confirmation round is verified (HMAC, expiry, company and user)
  // BEFORE any handler runs; a changed, expired or foreign state gets -32602.
  const server = new McpServer(
    { name: "stockroom-inventory", title: "Stockroom Inventory", version: "1.0.0" },
    { requestState: { verify: (state, request) => confirmCodec(tenant).verify(state, request) } },
  );
  // Every tool call is audited (who, which tool, when, outcome; never arguments).
  auditTools(server, tenant);
  // Core: inventory, purchase orders, the dashboard, and the company's people and settings.
  registerStockTools(server, tenant);
  registerPurchaseOrderTools(server, tenant);
  registerDashboardTool(server, tenant);
  registerCompanyTools(server, tenant);
  // The ui:// widget pages. Static HTML with no data, the same for every company.
  registerWidgets(server);
  // Extra 1: the playbook tools, and the skills this caller's company may see (private cache).
  registerPlaybookTools(server, tenant);
  skillsFor(tenant).attach(server);
  // Extra 2: the draft purchase order, in the caller's own UserState Durable Object.
  registerDraftTools(server, tenant);
  return server;
}

// Created once at module level. It holds no request data: only the factory and options.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

/**
 * /mcp: Better Auth verifies the bearer token (signature, issuer, audience = this
 * server's /mcp URL, expiry). Then resolveTenant looks up the user's CURRENT membership,
 * role and the company's tier, once for this request.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const tenant = await resolveTenant(claims);
    if (!tenant) {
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
        clientId: tenant.clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(MCP_RESOURCE),
        extra: { tenant },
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
      if (path === "/accept-invitation") return acceptInvitationPage();
      if (path === "/") {
        return new Response("Stockroom Inventory MCP server (step 21: the capstone). Connect your MCP client to /mcp.\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// The Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./state/user-state";
