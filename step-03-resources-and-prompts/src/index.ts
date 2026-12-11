/**
 * Step 03: Stockroom's account-notes MCP server, now with all three MCP primitives.
 *
 * - Tools (chosen by the model): list_notes, get_note, create_note, delete_note.
 * - Resources (chosen by the user or app): each note as note://{id}.
 * - Prompts (chosen by the user): summarize_notes.
 *
 * Same shape as steps 01 and 02:
 * - The handler is created ONCE, when the Worker starts (module level).
 * - The factory runs on EVERY request and builds a fresh McpServer.
 *
 * The notes themselves live in Workers KV (the NOTES binding), never in memory.
 */
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNotesPrompts } from "./notes/prompts";
import { registerNotesResources } from "./notes/resources";
import { registerNotesTools } from "./notes/tools";

/** Builds a brand-new MCP server for one request. Called by the handler, never cached. */
export function buildServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-notes",
    title: "Stockroom Notes",
    version: "3.0.0",
  });

  // When a note is created or deleted, the list of note resources changes. notify sends
  // notifications/resources/list_changed to every client holding a subscriptions/listen
  // stream open on THIS handler (this Worker instance). See NOTES.md for why that is enough here.
  registerNotesTools(server, () => mcpHandler.notify.resourcesChanged());
  registerNotesResources(server);
  registerNotesPrompts(server);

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
        "Stockroom MCP server (step 03: notes as tools, resources and a prompt). Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
