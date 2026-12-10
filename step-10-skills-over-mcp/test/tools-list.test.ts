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

  const READ_TOOLS = [
    "answer_business_question",
    "compare_designs",
    "describe_schema",
    "find_products",
    "get_company_playbook",
    "get_company_settings",
    "get_sales_summary",
    "list_company_members",
    "list_my_companies",
    "list_orders",
    "open_order_form",
    "search_sales_policy",
  ];
  const WRITE_TOOLS = ["add_policy_document", "create_order", "invite_member", "remove_member", "update_company_playbook", "update_company_settings"];

  it("offers the read tools and the write tools, and no switch-company or notes tools", () => {
    expect([...tools.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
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

  it("marks the company tools: settings and invitations change but don't destroy; removal is destructive", () => {
    for (const name of ["update_company_settings", "invite_member"]) {
      expect(tools.get(name)?.annotations, name).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
    expect(tools.get("remove_member")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });

  it("marks add_policy_document destructive (replacing a document deletes its old rules) but safe to repeat", () => {
    expect(tools.get("add_policy_document")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });

  it("marks update_company_playbook destructive (it replaces all three lists) but safe to repeat", () => {
    expect(tools.get("update_company_playbook")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });

  it("rejects unknown arguments on every tool, so no SQL (or company) can be slipped in", () => {
    for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) {
      expect(tools.get(name)?.inputSchema.additionalProperties, name).toBe(false);
    }
  });

  it("lists the ten business questions as an enum, not free text", () => {
    const question = (tools.get("answer_business_question")?.inputSchema.properties as Record<string, { enum?: string[] }>).question;
    expect(question?.enum).toHaveLength(10);
  });
});
