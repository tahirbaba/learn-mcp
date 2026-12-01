import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON Schema the model sees.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name cannot be empty.")
    .max(100, "Name must be 100 characters or fewer.")
    .describe("The person's name, for example 'Ayesha'."),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

export function registerGreetTool(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greets a person by name. Use this when the user asks you to say hello to, welcome or greet someone.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: {
        readOnlyHint: true, // changes nothing
        destructiveHint: false,
        idempotentHint: true, // same name, same answer
        openWorldHint: false, // touches no outside system
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
