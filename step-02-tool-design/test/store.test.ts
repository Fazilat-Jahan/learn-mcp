import { describe, expect, it } from "vitest";
import { listNoteSummaries, type NoteSummary } from "../src/notes/store";

// A fake KV that returns its keys a few at a time, the way real KV returns at
// most 1,000 keys per list call, so the test needs no thousand real writes.
function pagedKv(summaries: NoteSummary[], pageSize: number): KVNamespace {
  const list = async ({ cursor }: { cursor?: string }) => {
    const start = cursor === undefined ? 0 : Number(cursor);
    const keys = summaries.slice(start, start + pageSize).map((s) => ({ name: `note:${s.id}`, metadata: s }));
    const next = start + pageSize;
    return next < summaries.length
      ? { keys, list_complete: false, cursor: String(next) }
      : { keys, list_complete: true };
  };
  // Only list is used by listNoteSummaries; the cast is safe because nothing else is called.
  return { list } as unknown as KVNamespace;
}

describe("listNoteSummaries", () => {
  it("follows the cursor until every page is read", async () => {
    const summaries: NoteSummary[] = Array.from({ length: 7 }, (_, i) => ({
      id: `note_${String(i).padStart(12, "0")}`,
      account: "Paged Co",
      kind: "other",
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    }));
    const result = await listNoteSummaries(pagedKv(summaries, 3)); // pages of 3, 3 and 1
    expect(result).toHaveLength(7);
    expect(result.map((s) => s.id)).toEqual(summaries.map((s) => s.id));
  });
});
