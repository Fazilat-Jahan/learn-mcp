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

  const READ_TOOLS = ["answer_business_question", "compare_designs", "describe_schema", "get_sales_summary", "list_company_members", "list_orders"];

  it("offers the read tools, create_order and the admin members tool, and no notes tools", () => {
    expect([...tools.keys()].sort()).toEqual([...READ_TOOLS, "create_order"].sort());
  });

  it("gives every tool a title, a description and an output schema", () => {
    for (const tool of tools.values()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("marks every read tool read-only and not destructive", () => {
    for (const name of READ_TOOLS) {
      expect(tools.get(name)?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it("marks create_order as a write that adds but never destroys, and isn't safe to repeat", () => {
    expect(tools.get("create_order")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("rejects unknown arguments on the sales tools, so no SQL (or company) can be slipped in", () => {
    for (const name of ["answer_business_question", "compare_designs", "describe_schema", "list_orders", "get_sales_summary", "create_order"]) {
      expect(tools.get(name)?.inputSchema.additionalProperties, name).toBe(false);
    }
  });

  it("lists the ten business questions as an enum, not free text", () => {
    const question = (tools.get("answer_business_question")?.inputSchema.properties as Record<string, { enum?: string[] }>).question;
    expect(question?.enum).toHaveLength(10);
  });
});
