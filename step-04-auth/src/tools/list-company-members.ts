import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { quoted } from "../notes/store";

// The first tool whose answer depends on the caller's ROLE, not just on who
// they are. The company comes from the verified token (identity.orgId), so
// there is no company argument a member could change to see another company.

// No input: it always lists the caller's own company.
const inputSchema = z.object({});

const memberSchema = z.object({
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's email address."),
  role: z.string().describe("Their role in the company: 'admin' or 'member'."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 UTC timestamp."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe("Everyone in the company, oldest member first."),
});

interface MemberRow {
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

export function registerListCompanyMembers(server: McpServer, db: D1Database, identity: Identity): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their email and role (admin or member). Only company admins may use this tool; for anyone else it returns a permission error, so don't retry it.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      // The role was read from the member table for THIS request, so a member
      // promoted or demoted a moment ago gets the right answer straight away.
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Forbidden (403): only company admins can list company members, and you are a member. Don't retry; ask one of your company's admins if you need this list.",
            },
          ],
        };
      }

      let rows: MemberRow[];
      try {
        const result = await db
          .prepare(
            `SELECT user.name AS name, user.email AS email, member.role AS role, member.createdAt AS createdAt
               FROM member JOIN user ON user.id = member.userId
              WHERE member.organizationId = ?1
              ORDER BY member.createdAt`,
          )
          .bind(identity.orgId)
          .all<MemberRow>();
        rows = result.results;
      } catch (error) {
        console.error("list_company_members failed:", error);
        return {
          isError: true,
          content: [{ type: "text", text: "Couldn't read the member list: the database didn't respond. Nothing was changed. Try again in a moment." }],
        };
      }

      const members = rows.map((row) => ({
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: toIsoDate(row.createdAt),
      }));
      const lines = members.map((m) => `- ${quoted(m.name)} <${m.email}>: ${m.role}`);
      return {
        content: [{ type: "text", text: `Your company has ${members.length} member${members.length === 1 ? "" : "s"}:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );
}

// Better Auth stores dates in SQLite as ISO text (or, written by other tools,
// milliseconds). An unreadable value is passed on as it is rather than failing
// the whole list, which new Date(...).toISOString() would do by throwing.
function toIsoDate(value: string | number): string {
  const date = new Date(typeof value === "number" ? value : Date.parse(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}
