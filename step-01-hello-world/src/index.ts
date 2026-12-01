/**
 * Step 01: a minimal remote MCP server for Stockroom, on Cloudflare Workers.
 *
 * Two lifetimes matter here:
 * - The handler below is created ONCE, when the Worker starts (module level).
 * - The factory passed to it runs on EVERY request and builds a fresh McpServer.
 *
 * A Worker isolate serves many requests from many users at the same time, so
 * nothing about a request may live in module scope. Building the server per
 * request keeps each call isolated (book lesson 17.4).
 */
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerGreetTool } from "./tools/greet";
import { registerGetTimeTool } from "./tools/get-time";

/** Builds a brand-new MCP server for one request. Called by the handler, never cached. */
export function buildServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-hello",
    title: "Stockroom Hello",
    version: "1.0.0",
  });

  registerGreetTool(server);
  registerGetTimeTool(server);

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

    // A friendly landing page, so opening the Worker URL in a browser explains itself.
    if (url.pathname === "/") {
      return new Response(
        "Stockroom MCP server (step 01). Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
