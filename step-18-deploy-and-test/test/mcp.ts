import { exports } from "cloudflare:workers";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  // The tests read whichever fields they need from each tool's structured output.
  structuredContent?: Record<string, unknown>;
};

/**
 * Sends one JSON-RPC request to the Worker's /mcp endpoint, the way an MCP client would.
 * Like a real client, it copies the target (a tool or prompt name, or a resource URI) into
 * the Mcp-Name header, so the server can route the request without parsing the body.
 */
export async function rpc(method: string, params: Record<string, unknown>, token?: string, capabilities: Record<string, unknown> = {}) {
  // Step 14: tasks/* name their task in Mcp-Name too (SEP-2663's routing header).
  const target = params.name ?? params.uri ?? params.taskId;
  const name = typeof target === "string" ? target : undefined;
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host; the server checks it to block DNS-rebinding attacks.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        // Since 2026-07-28 there is no handshake: every request carries its own context.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": capabilities,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as { result: unknown; error?: { message: string } };
}

export async function callTool(name: string, args: Record<string, unknown>, token: string): Promise<ToolResult> {
  const body = await rpc("tools/call", { name, arguments: args }, token);
  if (body.error) throw new Error(body.error.message);
  return body.result as ToolResult;
}

/** Step 14: the client capabilities of a client that supports the Tasks extension. */
export const WITH_TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

/**
 * Step 16: calls a destructive tool the way a client WITHOUT elicitation must: the first
 * call returns a confirmation_token and changes nothing, the second sends it back.
 */
export async function callConfirmed(name: string, args: Record<string, unknown>, token: string): Promise<ToolResult> {
  const first = await callTool(name, args, token);
  const sealed = (first.structuredContent as { confirmation_token?: string } | undefined)?.confirmation_token;
  if (!sealed) return first; // refused before confirming (not an admin, unknown email, ...)
  return callTool(name, { ...args, confirmation_token: sealed }, token);
}
