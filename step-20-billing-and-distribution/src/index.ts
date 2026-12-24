/**
 * Step 16: security hardening. Destructive tools ask the user to confirm (elicitation, or a
 * sealed two-call token), every tool call is audited, and text outsiders can write is
 * marked as data. The threat model and the test for each risk are in SECURITY.md.
 *
 * Step 15: business events (MCP Events extension). create_order (and imports) write
 * order.created, and sales.threshold_reached once a month, into an outbox table in the
 * order's own transaction; the events queue publishes them to webhook subscribers after
 * the commit. events/list, events/poll, events/subscribe and events/unsubscribe serve
 * clients with the extension; list_recent_events serves the rest.
 *
 * Step 14: long-running work as MCP Tasks. generate_sales_report answers a client that
 * supports the Tasks extension with a task handle (the Workflow instance ID); tasks/get,
 * tasks/update and tasks/cancel then follow, answer and stop that Workflow run. Step 13's
 * tools stay as the fallback for clients without Tasks. A TaskStatus widget shows progress.
 *
 * Step 13: a durable sales-report job on Cloudflare Workflows: start_sales_report starts a
 * SalesReportWorkflow run, get_report_status shows its step and result, approve_report
 * (admins) sends the approval event its last step waits for.
 *
 * Step 12: bulk order imports through Cloudflare Queues: bulk_import_orders queues CSV rows
 * in batches, the queue() handler below saves them idempotently, get_import_status reports.
 *
 * Step 11: per-user state in Durable Objects: a UserState object per user holds a draft
 * order (add_to_draft, view_draft, clear_draft, submit_draft) and a write rate limit.
 * The /mcp handler stays stateless; the object is the only place that state lives.
 *
 * Step 10: Stockroom's sales MCP server, multi-tenant, serving skills (Skills over MCP): a
 * shared monthly-sales-review and a company-playbook built for each company. React widgets
 * (MCP Apps) for orders, sales and order entry. It also searches sales policies and products by meaning (pgvector on Neon, bge-m3 embeddings on Workers AI). Sign-in in D1; business
 * data in Neon, reached through Hyperdrive as a least-privilege role with row-level
 * security. Shared-tier companies use the shared database, an enterprise company its own.
 *
 * Routes:
 * - /mcp                    The MCP server. Needs a valid access token (else 401 with
 *                           discovery info, so the client starts the sign-in).
 * - /.well-known/...        OAuth discovery documents (served by Better Auth).
 * - /api/auth/...           Better Auth: sign-in, OAuth authorize/token, JWKS.
 * - /login, /select-company, /consent   The sign-in pages.
 * - /accept-invitation      Where an invited person accepts an invitation (step 7).
 *
 * Same shape as before: the MCP handler is created once at module level, and the
 * factory builds a fresh McpServer for every request, for one tenant context.
 */
import { handleQueueBatch } from "./imports/consumer";
import { confirmCodec } from "./security/confirm";
import { auditTools } from "./security/audit";
import { registerEventHandlers } from "./events/handlers";
import { handleEventsBatch, isEventsQueue } from "./events/publish";
import { registerEventTools } from "./events/tools";
import { registerImportTools } from "./imports/tools";
import { registerTaskHandlers } from "./reports/tasks";
import { registerReportTools } from "./reports/tools";
import { registerDraftTools } from "./state/draft-tools";
import { skillsFor } from "./skills/skills";
import { registerPlaybookTools } from "./skills/tools";
import { registerWidgets } from "./widgets/resources";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { auth, ISSUER, MCP_RESOURCE } from "./auth/auth";
import { acceptInvitationPage, consentPage, loginPage, selectCompanyPage } from "./auth/pages";
import { registerCompanyTools } from "./company/tools";
import { registerOrderTools } from "./orders/tools";
import { registerSalesTools } from "./sales/tools";
import { registerDashboardTool } from "./sales/dashboard";
import { registerSearchTools } from "./search/tools";
import { meterTools } from "./billing/meter";
import { checkoutDonePage, pricingPage } from "./billing/pages";
import { registerBillingTools } from "./billing/tools";
import { handleStripeWebhook } from "./billing/webhook";
import { resolveTenant, type TenantContext } from "./tenant/context";

/**
 * Builds a brand-new MCP server for one request and one tenant context. The context
 * arrives through the SDK's authInfo, which only /mcp's auth check below sets.
 */
export function buildServer(request: McpRequestContext): McpServer {
  const tenant = request.authInfo?.extra?.tenant as TenantContext | undefined;
  // Defence in depth: /mcp never reaches here without a tenant context.
  if (!tenant) throw new Error("No tenant context for this MCP request.");

  // Step 16: requestState from a confirmation round is verified (HMAC, expiry, company and
  // user) BEFORE any handler runs; a changed, expired or foreign state gets -32602.
  const server = new McpServer(
    { name: "stockroom-sales", title: "Stockroom Sales", version: "20.0.0" },
    { requestState: { verify: (state, request) => confirmCodec(tenant).verify(state, request) } },
  );
  // Step 16: every tool call is audited (who, which tool, when, outcome; never arguments).
  auditTools(server, tenant);
  // Step 20: every tool call is checked against the company's plan and counted (after the
  // audit wrapper, so a refused call is still audited).
  meterTools(server, tenant);
  // Every handler gets the same context. The company comes only from the verified token;
  // forTenant(tenant) picks the company's database and sets it for row-level security.
  registerSalesTools(server, tenant);
  // Step 19: the intent-driven dashboard.
  registerDashboardTool(server, tenant);
  registerOrderTools(server, tenant);
  registerCompanyTools(server, tenant);
  registerSearchTools(server, tenant);
  // Step 20: the plan, usage and upgrade tools.
  registerBillingTools(server, tenant);
  // Step 9: the ui:// widget pages. Static HTML with no data, the same for every company.
  registerWidgets(server);
  // Step 10: playbook tools, and the skills this caller's company may see (private cache).
  registerPlaybookTools(server, tenant);
  skillsFor(tenant).attach(server);
  // Step 11: the draft order tools, backed by the caller's UserState Durable Object.
  registerDraftTools(server, tenant);
  // Step 12: bulk imports, handed to a queue, and their status.
  registerImportTools(server, tenant);
  // Step 13: the sales-report Workflow's tools (step 14 adds generate_sales_report, a task).
  registerReportTools(server, tenant);
  // Step 14: the MCP Tasks extension's methods (tasks/get, tasks/update, tasks/cancel),
  // each answered from the Workflow's row for the caller's own company.
  registerTaskHandlers(server, tenant);
  // Step 15: the Events extension's methods, and list_recent_events for clients without it.
  registerEventHandlers(server, tenant);
  registerEventTools(server, tenant);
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
    // Step 20: Stripe's webhook (signature-checked; the only way a plan changes).
    if (path === "/stripe/webhook") return handleStripeWebhook(request);
    if (path.startsWith("/api/auth/") || path.startsWith("/.well-known/")) return auth.handler(request);
    if (request.method === "GET") {
      if (path === "/login") return loginPage();
      if (path === "/select-company") return selectCompanyPage();
      if (path === "/consent") return consentPage(url);
      if (path === "/accept-invitation") return acceptInvitationPage();
      if (path === "/pricing") return pricingPage();
      if (path === "/billing/done") return checkoutDonePage();
      if (path === "/") {
        return new Response(
          "Stockroom MCP server (step 20: Billing and distribution). Connect your MCP client to /mcp.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
    }
    return new Response("Not found", { status: 404 });
  },

  // Step 12: both import queues arrive here. Step 15: so does the events queue.
  async queue(batch): Promise<void> {
    if (isEventsQueue(batch.queue)) await handleEventsBatch(batch);
    else await handleQueueBatch(batch);
  },
} satisfies ExportedHandler<Env>;

// The Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./state/user-state";
export { CompanyUsage } from "./billing/usage";
export { SalesReportWorkflow } from "./reports/workflow";
