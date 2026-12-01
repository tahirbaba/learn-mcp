import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe(
      "An IANA time zone such as 'Asia/Karachi' or 'America/New_York'. Leave it out for UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
  local: z.string().describe("The current date and time, written for people, in that time zone."),
});

/** True if the runtime recognises the IANA time zone name. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTimeTool(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, optionally in a given IANA time zone. Use this when the user asks what time or date it is somewhere.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false, // the answer changes every second
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      // A recoverable error: tell the model what went wrong and how to fix it,
      // so it can retry with a valid zone instead of giving up.
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${timeZone}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const output = {
        timezone: timeZone,
        iso: now.toISOString(),
        local: new Intl.DateTimeFormat("en-US", {
          timeZone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now),
      };

      return {
        content: [{ type: "text", text: `It is ${output.local} (${timeZone}).` }],
        structuredContent: output,
      };
    },
  );
}
