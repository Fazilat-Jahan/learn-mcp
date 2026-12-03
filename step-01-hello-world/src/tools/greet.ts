import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON
// Schema the model sees, so the limits here are part of the "prompt".
const inputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "name must not be empty")
    .max(100, "name must be at most 100 characters")
    .describe("The name of the person to greet, for example 'Ayesha'."),
});

const outputSchema = z.object({
  greeting: z.string().describe("The greeting text."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name with a short, friendly message. Use this when the user asks you to say hello to, welcome or greet someone.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      // Short text for the model and the chat, plus structured data that
      // matches outputSchema for clients that use it.
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
