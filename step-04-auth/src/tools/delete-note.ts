import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote, getNote, noteIdSchema, noteSchema, notFound, quoted, storageError, type Note, type NoteOwner } from "../notes/store";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  deleted: noteSchema.describe("The note that was deleted, as it was before deletion."),
});

export function registerDeleteNote(server: McpServer, kv: KVNamespace, owner: NoteOwner, onNotesChanged: () => void): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one sales note by its ID. It cannot be undone. Use this only when the user asks to delete or remove a note; if you don't have the note's ID, find it with list_notes first.",
      inputSchema,
      outputSchema,
      // Destructive: the host should ask the user first. Idempotent: deleting
      // the same note again changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      // Read first, so a wrong ID gets a clear error instead of a silent success,
      // and so the reply can say exactly what was removed.
      let note: Note | null;
      try {
        note = await getNote(kv, owner, id);
      } catch (error) {
        return storageError(`find note ${id} to delete it`, "Nothing was deleted.", error);
      }
      if (note === null) return notFound(id);

      try {
        await deleteNote(kv, owner, id);
      } catch (error) {
        // Deleting again is safe (the tool is idempotent), so a retry is fine.
        return storageError(
          `delete note ${id}`,
          "It may not have been deleted; check with get_note, and deleting it again is safe.",
          error,
        );
      }
      // Only after a successful delete: a missing ID or a failure changed no list.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Deleted ${note.kind} note ${note.id} for ${quoted(note.account)}.` }],
        structuredContent: { deleted: note },
      };
    },
  );
}
