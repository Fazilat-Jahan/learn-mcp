import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  accountSchema,
  listNoteSummaries,
  noteKindSchema,
  noteSummarySchema,
  quoted,
  storageError,
  type NoteSummary,
} from "../notes/store";

const inputSchema = z.object({
  account: accountSchema
    .optional()
    .describe(
      "Only notes whose customer account contains this text, ignoring case, for example 'karachi'. Leave it out for every account.",
    ),
  kind: noteKindSchema.optional().describe("Only notes of this kind. Leave it out for every kind."),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be a whole number from 1 to 50.")
    .max(50, "limit must be a whole number from 1 to 50; to see more, narrow the account or kind filter.")
    .default(20)
    .describe("The most notes to return, newest first. 1 to 50, default 20."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("The matching notes, newest first, without their text."),
  total: z.number().int().describe("How many notes match, including any beyond the limit."),
});

export function registerListNotes(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the sales notes saved for customer accounts, newest first, optionally filtered by account name or kind. Returns each note's ID, account, kind and date, but not its text: use get_note with an ID to read a note in full. Use this to find notes, see what was recorded about a customer, or look up a note's ID.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ account, kind, limit }) => {
      let all: NoteSummary[];
      try {
        all = await listNoteSummaries(kv);
      } catch (error) {
        return storageError("list the notes", "Nothing was changed.", error);
      }
      const needle = account?.toLowerCase();
      const matches = all
        .filter((n) => needle === undefined || n.account.toLowerCase().includes(needle))
        .filter((n) => kind === undefined || n.kind === kind)
        // ISO timestamps sort correctly as strings.
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const notes = matches.slice(0, limit);

      // A short summary for the chat. The full list is in structuredContent.
      let text: string;
      if (notes.length === 0) {
        text = all.length === 0 ? "There are no notes yet. Use create_note to add one." : "No notes match those filters.";
      } else {
        const lines = notes.map((n) => `- ${n.id}: ${n.kind} note for ${quoted(n.account)} (${n.createdAt.slice(0, 10)})`);
        const more = matches.length > notes.length ? ` Narrow the filters or raise the limit to see the rest.` : "";
        text = `Showing ${notes.length} of ${matches.length} notes.${more}\n${lines.join("\n")}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, total: matches.length },
      };
    },
  );
}
