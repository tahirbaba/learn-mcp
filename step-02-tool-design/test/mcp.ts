import { exports } from "cloudflare:workers";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  // The tests read whichever fields they need from each tool's structured output.
  structuredContent?: Record<string, unknown>;
};

/** Sends one JSON-RPC request to the Worker's /mcp endpoint, the way an MCP client would. */
export async function rpc(method: string, params: Record<string, unknown>, name?: string) {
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
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as { result: unknown; error?: { message: string } };
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const body = await rpc("tools/call", { name, arguments: args }, name);
  if (body.error) throw new Error(body.error.message);
  return body.result as ToolResult;
}
