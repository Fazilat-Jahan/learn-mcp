import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  accountSchema,
  newNoteId,
  noteKindSchema,
  noteSchema,
  putNote,
  quoted,
  storageError,
  textField,
  type Note,
  type NoteOwner,
} from "../notes/store";

const inputSchema = z.object({
  account: accountSchema.describe("The customer account the note is about, for example 'Karachi Foods'."),
  text: textField("text", "Called Ali, wants a price list on Friday")
    .trim()
    .min(1, "text must not be empty")
    .max(2000, "text must be at most 2,000 characters")
    .describe("The note itself, for example 'Called Ali, wants a price list on Friday'."),
  kind: noteKindSchema.default("other"),
});

const outputSchema = noteSchema;

export function registerCreateNote(server: McpServer, kv: KVNamespace, owner: NoteOwner, onNotesChanged: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new sales note about a customer account, such as a call, a meeting, an email or a follow-up to do. Returns the new note with its ID. Each call adds a separate note; there is no tool to edit a note.",
      inputSchema,
      outputSchema,
      // Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, text, kind }) => {
      const note: Note = { id: newNoteId(), account, kind, text, createdAt: new Date().toISOString() };
      try {
        await putNote(kv, owner, note);
      } catch (error) {
        // A failed write usually saved nothing, but a timeout can't promise
        // that. Checking first stops a blind retry from saving the note twice.
        return storageError(
          `save the note for ${quoted(account)}`,
          `It may not have been saved: before trying again, check with list_notes (account ${quoted(account)}) so the note isn't saved twice.`,
          error,
        );
      }
      // Only after a successful write: a failed save changed no list.
      onNotesChanged();

      return {
        content: [{ type: "text", text: `Saved ${note.kind} note ${note.id} for ${quoted(note.account)}.` }],
        structuredContent: note,
      };
    },
  );
}
