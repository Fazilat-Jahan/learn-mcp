import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type TenantContext, toRole } from "../tenant";
import { quoted } from "./shared";

// Lists the companies the signed-in user belongs to, and which one this
// connection speaks for. It changes nothing: a token speaks for ONE company
// for its whole life, chosen on the company page when the user connected.
// To work in another company, the user reconnects. There is deliberately no
// switch_company tool: a tool that changed the company would let text the
// model reads steer a call into another company's data.

const inputSchema = z.strictObject({});

const outputSchema = z.object({
  companies: z.array(
    z.object({
      name: z.string().describe("The company's name."),
      role: z.enum(["admin", "member"]).describe("The user's role in that company."),
      current: z.boolean().describe("True for the company this connection works in."),
    }),
  ),
  howToSwitch: z.string().describe("What the user must do to work in another company."),
});

const HOW_TO_SWITCH =
  "To work in another company, disconnect and reconnect this server in the app's connector settings, then choose that company on the company page. No tool can change the company of this connection.";

export function registerListMyCompanies(server: McpServer, authDb: D1Database, ctx: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies you belong to, your role in each, and which one this connection works in. Use it when the user asks which companies they can use or wants to work in a different company. It can't switch companies: tell the user to reconnect the server and pick the other company.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      let rows: { name: string; role: string; id: string }[];
      try {
        // Only the caller's own memberships, by the user ID from the token.
        const result = await authDb
          .prepare(
            `SELECT organization.id AS id, organization.name AS name, member.role AS role
               FROM member JOIN organization ON organization.id = member.organizationId
              WHERE member.userId = ?1
              ORDER BY organization.name`,
          )
          .bind(ctx.userId)
          .all<{ id: string; name: string; role: string }>();
        rows = result.results;
      } catch (error) {
        console.error("list_my_companies failed:", error instanceof Error ? error.message : "unknown error", { requestId: ctx.requestId });
        return { isError: true, content: [{ type: "text", text: "Couldn't read your companies: the database didn't respond. Nothing was changed. Try again in a moment." }] };
      }

      // Company IDs stay on the server: the model has no use for them, and no
      // tool takes one.
      const companies = rows.map((r) => ({
        name: r.name,
        role: toRole(r.role),
        current: r.id === ctx.orgId,
      }));
      const lines = companies.map((c) => `- ${quoted(c.name)}: ${c.role}${c.current ? " (this connection)" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n\n${HOW_TO_SWITCH}` }],
        structuredContent: { companies, howToSwitch: HOW_TO_SWITCH },
      };
    },
  );
}
