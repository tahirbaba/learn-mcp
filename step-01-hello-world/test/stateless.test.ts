import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/** Sends one tools/call request to the Worker's /mcp endpoint, the way an MCP client would. */
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host; the server checks it to block DNS-rebinding attacks.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        // Since 2026-07-28 there is no handshake: every request carries its own context.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: { isError?: boolean; structuredContent?: { greeting?: string } };
  };
}

describe("stateless server", () => {
  it("keeps 20 concurrent greet calls separate", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Fire every request at once, so they overlap inside the same isolate.
    const results = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    results.forEach((body, i) => {
      expect(body.id).toBe(i + 1);
      expect(body.result.isError).toBeFalsy();
      expect(body.result.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! Welcome to Stockroom.`,
      );
    });
  });

  it("rejects an empty name with a recoverable error", async () => {
    const body = await callTool(1, "greet", { name: "" });
    expect(body.result.isError).toBe(true);
  });

  it("explains an unknown time zone instead of crashing", async () => {
    const body = await callTool(1, "get_time", { timezone: "Mars/Base" });
    expect(body.result.isError).toBe(true);
  });
});
