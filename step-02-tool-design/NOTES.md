Live MCP URL: https://learn-mcp-step-02.fazilat-jahan.workers.dev/mcp

# Step 02 notes: Designing good tools

The step 01 demo tools are replaced by a notes toolset for Stockroom's sales reps, stored in Workers KV (binding `NOTES`, namespace `learn-mcp-step-02-notes`), never in the Worker's memory:

- `list_notes`: summaries (ID, account, kind, date), newest first, filtered by account or kind.
- `get_note`: one note in full, by its ID.
- `create_note`: saves a note for a customer account (`kind`: call, meeting, email, follow_up or other).
- `delete_note`: permanently deletes a note by its ID.

`src/notes/store.ts` is the only file that touches KV. Each tool has a tight Zod schema (IDs like `note_k3f9x2m7q1ab`), a description that points to its sibling tools, a short text summary plus `structuredContent`, honest annotations, and recoverable errors (not found → "use list_notes"; a KV failure → a safe message saying what happened to the data and what to do next). User-written text goes back to the model quoted (account names everywhere, and a note's text also labelled as data), so a note can't pose as an instruction.

## Run locally

```bash
cd step-02-tool-design
npm install
npm run dev
```

The server is at `http://localhost:8787/mcp`, using a local copy of KV. Connect the MCP Inspector (`npx @modelcontextprotocol/inspector`, transport **Streamable HTTP**) to list and call the tools.

## Test

```bash
npm run typecheck   # regenerates worker-configuration.d.ts (with NOTES), then type-checks src/ and test/
npm test            # 22 tests in the Workers runtime, one file at a time
```

The tests cover create, read, list and delete; the filters, limit and order; malformed IDs and bad input with clear messages; the not-found error; a note containing injected instructions (returned quoted, as data); listing across several KV pages; a KV store that always fails (safe errors, nothing internal leaked); 20 concurrent saves; and the annotations in `tools/list`. A full run takes about a minute on `/mnt/c`.

## Deploy

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes   # once; its id goes in wrangler.jsonc
npm run deploy
```

## Tool selection in Claude and ChatGPT

I tried five prompts worded the way a sales rep would talk, without naming any tool: saving a call note, saving a follow-up, asking what I had on an account, asking for a note's full text, and asking to scrap a reminder. **All five picked the right tool in both Claude and ChatGPT.**

- `claude.png`: Claude picking the right notes tool.
- `chatgpt.png`: ChatGPT saving a note with `create_note`; the note ID in the reply comes from my server.

**Annotations at work.** Claude grouped the connector's tools into **Read-only** and **Write/delete** from their annotations, and asked for my approval before the first delete. ChatGPT asked for permission before running a write tool.

**Bad vs good design.** See [TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md): a deliberately bad `save` tool (not registered) compared with `create_note`.

**Observation.** Notes I saved in Claude also appeared in ChatGPT. There is no sign-in yet, so every user of the server shares one KV namespace and sees everyone's notes. Step 4 fixes this with Better Auth and per-user notes.

## Reflection

- **What I learned:** The model never sees my code, only each tool's name, description and schema, so those decide which tool it calls. Annotations matter too: Claude grouped my tools into Read-only and Write/delete and asked before the first delete. I also learned that a saved note is user data that can pose as an instruction, so it must be quoted and labelled as data.
- **What was hard, and how I got past it:** npm install and the tests on /mnt/c took more than 10 minutes, and my screenshots had the wrong names (claude.jpeg, chatGPT.png), which Claude fixed. I noticed that notes saved in Claude appeared in ChatGPT, because there is no sign-in yet and everyone shares one KV namespace.
- **What I will learn next on my own:** How sign-in and per-company keys (steps 4 and 7) keep one user's notes away from another's.
