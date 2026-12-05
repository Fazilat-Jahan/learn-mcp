import { beforeAll, describe, expect, it } from "vitest";
import { type ListedTool, listTools } from "./mcp-client";

// What hosts see before the model calls anything. The annotations here decide
// whether Claude and ChatGPT run a tool straight away or ask the user first,
// so a change to them should be deliberate, and this test makes it visible.
describe("tools/list", () => {
  let tools: Map<string, ListedTool>;

  beforeAll(async () => {
    tools = new Map((await listTools()).map((t) => [t.name, t]));
  }, 60_000);

  it("offers the four notes tools and the admin members tool", () => {
    expect([...tools.keys()].sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
  });

  it("gives every tool a title, a description and an output schema", () => {
    for (const tool of tools.values()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks the read tools read-only and not destructive", () => {
    for (const name of ["list_notes", "get_note", "list_company_members"]) {
      expect(tools.get(name)?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it("marks create_note as a write that is safe but not repeatable", () => {
    expect(tools.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("marks delete_note destructive", () => {
    expect(tools.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});
