# Tool design: a bad `save` and a good `create_note`

Both tools store a sales note in Workers KV. The code that runs is almost the same. What differs is what the **model** sees, and that is all it has to decide which tool to call and with what arguments.

- Bad: [`src/tools/bad/create-note-bad.ts`](src/tools/bad/create-note-bad.ts) (not registered, so no client sees it)
- Good: [`src/tools/create-note.ts`](src/tools/create-note.ts)

## What the model sees

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save` | `create_note` |
| Title | none | "Save an account note" |
| Description | none | Saves a sales note about a customer account (a call, meeting, email or follow-up), returns the new note with its ID, and says each call adds a separate note |
| Inputs | `a`, `b?`, `t?`: any strings, no descriptions | `account` (required, 1–100 chars, e.g. 'Karachi Foods'), `text` (required, 1–2000 chars), `kind` (one of `call`, `meeting`, `email`, `follow_up`, `other`; default `other`) |
| Output | the word `ok` | the saved note with its ID, as text and `structuredContent` checked against an `outputSchema` |
| Annotations | none, so the host assumes the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |
| On failure | the raw KV error, or a silent overwrite when two IDs collide | a safe message saying whether anything was saved, and what to check before retrying |

## Why the good version gets called correctly more often

1. **It gets found.** claude.ai loads a connector's tools on demand by searching their names and descriptions for the user's words. "Add a note for Karachi Foods" matches `create_note`, whose name and description say "note". `save` has no description and never mentions notes, so it may never reach the model.
2. **It gets chosen over the wrong tool.** With no description, `save` looks like it could save anything: a file, a setting, a draft. The model either skips it or calls it for the wrong job. `create_note` says what it saves and what it returns.
3. **The arguments land in the right place.** Faced with `a` and `b`, the model has to guess which is the account and which is the text, and it will sometimes guess wrong. Named, described fields with an example each leave nothing to guess.
4. **Bad calls fail early, with a fix.** In the bad schema, an empty note, a 50 KB paste or `t: "urgent"` are all accepted and stored. The good schema rejects them with a message the model can act on ("kind must be one of: call, meeting, email, follow_up, other").
5. **The next call works.** `ok` leaves the model unable to say which note it saved, or to delete it later. `create_note` returns the ID, so "actually, delete that" goes straight to `delete_note`.
6. **The host can treat it safely.** With no annotations, a host can't tell `save` from a delete, so it treats it as risky. Honest hints let it ask for approval in proportion to the risk.

## Try it yourself

To see what a client receives, register both tools for a moment: add `registerSaveBad(server, env.NOTES)` to `createServer()` in `src/server.ts`, run `npm run dev`, and connect the MCP Inspector to `http://localhost:8787/mcp`. Compare the two entries in the tool list (the Inspector shows exactly what the model is given), then call `save` with an empty `a` and see that it is accepted and answers `ok`. **Remove the line afterwards and never deploy it**: two tools that do the same job confuse the model, which is the lesson in a nutshell. The tools/list test fails while it is registered, as a reminder.
