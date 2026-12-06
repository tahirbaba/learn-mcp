/**
 * Step 02: Stockroom's account-notes MCP server, on Cloudflare Workers.
 *
 * Same shape as step 01:
 * - The handler is created ONCE, when the Worker starts (module level).
 * - The factory runs on EVERY request and builds a fresh McpServer.
 *
 * The notes themselves live in Workers KV (the NOTES binding), never in memory.
 */
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNotesTools } from "./notes/tools";

/** Builds a brand-new MCP server for one request. Called by the handler, never cached. */
export function buildServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-notes",
    title: "Stockroom Notes",
    version: "2.0.0",
  });

  registerNotesTools(server);

  return server;
}

// Created once at module level. It holds no request data: only the factory and options.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/") {
      return new Response(
        "Stockroom MCP server (step 02: account notes). Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
