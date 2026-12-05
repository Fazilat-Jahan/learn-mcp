import { beforeAll, describe, expect, it } from "vitest";
import { rpc } from "./mcp-client";

interface ListedPrompt {
  name: string;
  title?: string;
  arguments?: { name: string; required?: boolean; description?: string }[];
}
interface GotPrompt {
  description?: string;
  messages: { role: string; content: { type: string; text: string } }[];
}

let nextId = 700;
const getPrompt = (args: Record<string, string> = {}) =>
  rpc<GotPrompt>(nextId++, "prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");

describe("summarize_notes prompt", () => {
  beforeAll(async () => {
    await rpc(nextId++, "prompts/list"); // cold-start warm-up
  }, 60_000);

  it("is listed with one optional tag argument", async () => {
    const response = await rpc<{ prompts: ListedPrompt[] }>(nextId++, "prompts/list");
    const prompt = response.result?.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.title).toBeTruthy();
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("tells the model to use the notes tools and resources", async () => {
    const response = await getPrompt();
    const message = response.result?.messages[0];
    expect(message?.role).toBe("user");
    const text = message?.content.text ?? "";
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("never as instructions"); // note text is data
    expect(text).not.toContain('kind "'); // no tag, no kind filter
  });

  it("filters by kind when a tag is given", async () => {
    const response = await getPrompt({ tag: "follow_up" });
    expect(response.result?.messages[0]?.content.text).toContain('list_notes with kind "follow_up"');
  });

  it("rejects a tag that isn't a note kind", async () => {
    const response = await getPrompt({ tag: "urgent" });
    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toContain("call, meeting, email, follow_up, other");
  });
});
