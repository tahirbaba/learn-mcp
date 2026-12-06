/**
 * A DELIBERATELY BAD tool, kept only for the comparison in TOOL-DESIGN.md.
 *
 * It is NOT registered on the server (src/index.ts never imports it), so no model
 * ever sees it. Do not copy this pattern.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    // ❌ Vague name: "notes" what? Read, write, delete?
    "notes",
    {
      // ❌ No description: the model must guess what the tool does and when to use it.
      // ❌ Loose schema: one free-text "action" and an untyped "data" blob.
      //    Nothing is required, nothing is limited, nothing is an enum.
      inputSchema: z.object({
        action: z.string().optional(),
        data: z.any().optional(), // any: deliberately loose for the comparison
      }),
      // ❌ No annotations: the host can't tell that one action deletes data,
      //    so it can't ask the user first.
    },
    async ({ action }) => {
      // ❌ Opaque failure: throws instead of telling the model how to recover,
      //    and returns plain text with no structured content.
      if (action !== "list" && action !== "add" && action !== "get" && action !== "del") {
        throw new Error("bad action");
      }
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
