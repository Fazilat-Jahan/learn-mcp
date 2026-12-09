import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { authForRequest } from "../auth/instance";
import type { TenantContext } from "../tenant";
import { adminOnly } from "./shared";

// invite_member and remove_member: admin-only tools that change who belongs
// to the caller's company.
//
// Why not Better Auth's organization endpoints (/organization/invite-member,
// /organization/remove-member)? They expect a signed-in BROWSER session
// (a cookie), and an MCP call carries the connector's OAuth access token
// instead. So these tools write through Better Auth's own database adapter,
// the same layer those endpoints use, and do the endpoints' checks
// themselves: the caller's admin role (from the tenant context, read on this
// request) and the company, which is ALWAYS ctx.orgId from the verified token.
// Every read and write below has organizationId = ctx.orgId in its where clause.

export type AuthAdapter = Awaited<ReturnType<typeof authForRequest>["$context"]>["adapter"];

// Better Auth's default lifetime for an invitation.
const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000;

interface UserRow {
  id: string;
  email: string;
}
interface MemberRow {
  id: string;
  role: string;
}
interface InvitationRow {
  id: string;
  role: string | null;
  expiresAt: Date;
}

const emailSchema = z
  .email()
  .max(254)
  .transform((e) => e.trim().toLowerCase());

export function registerMemberTools(server: McpServer, adapter: () => Promise<AuthAdapter>, baseURL: string, ctx: TenantContext): void {
  const acceptUrl = (id: string) => `${baseURL}/accept-invitation?id=${encodeURIComponent(id)}`;

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to your company by email, as a member or an admin. Only company admins may use it; for a member it returns a permission error, so don't retry. The server sends no email: give the returned link to the user to pass on. The invitee opens it, signs in with that exact email address (it must be verified) and accepts. Inviting the same address again returns the same open invitation.",
      inputSchema: z.strictObject({
        email: emailSchema.describe("The invitee's email address. They must sign in with exactly this address to accept."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role once they accept. Default: member."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["member", "admin"]),
        expiresAt: z.string().describe("When the invitation stops working, ISO 8601 UTC."),
        acceptUrl: z.string().describe("The link the invitee opens to accept."),
        alreadyInvited: z.boolean().describe("True if an open invitation for this address already existed and was returned instead."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      const refused = adminOnly(ctx, "invite people to the company");
      if (refused !== null) return refused;

      try {
        const db = await adapter();
        const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
        if (user !== null) {
          const existing = await db.findOne<MemberRow>({
            model: "member",
            where: [
              { field: "organizationId", value: ctx.orgId },
              { field: "userId", value: user.id },
            ],
          });
          if (existing !== null) {
            return { isError: true, content: [{ type: "text", text: `${email} is already in your company. Nothing was changed.` }] };
          }
        }

        const open = (
          await db.findMany<InvitationRow>({
            model: "invitation",
            where: [
              { field: "organizationId", value: ctx.orgId },
              { field: "email", value: email },
              { field: "status", value: "pending" },
            ],
          })
        ).find((i) => new Date(i.expiresAt).getTime() > Date.now());
        if (open !== undefined) {
          const openRole = open.role === "admin" ? "admin" : "member";
          const expiresAt = new Date(open.expiresAt).toISOString();
          return {
            content: [{ type: "text", text: `${email} already has an open invitation (as ${openRole}, until ${expiresAt}). Share this link: ${acceptUrl(open.id)}` }],
            structuredContent: { email, role: openRole, expiresAt, acceptUrl: acceptUrl(open.id), alreadyInvited: true },
          };
        }

        const now = new Date();
        const created = await db.create<Record<string, unknown>, InvitationRow>({
          model: "invitation",
          data: {
            organizationId: ctx.orgId,
            email,
            role,
            status: "pending",
            expiresAt: new Date(now.getTime() + INVITATION_LIFETIME_MS),
            createdAt: now,
            inviterId: ctx.userId,
          },
        });
        const expiresAt = new Date(created.expiresAt).toISOString();
        return {
          content: [
            {
              type: "text",
              text: `Invited ${email} as ${role}, until ${expiresAt}. The server sends no email: share this link with them: ${acceptUrl(created.id)}. They must sign in with ${email}, and that address must be verified.`,
            },
          ],
          structuredContent: { email, role, expiresAt, acceptUrl: acceptUrl(created.id), alreadyInvited: false },
        };
      } catch (error) {
        console.error("invite_member failed:", error instanceof Error ? error.message : "unknown error", { orgId: ctx.orgId, requestId: ctx.requestId });
        return { isError: true, content: [{ type: "text", text: "Couldn't create the invitation: the sign-in database didn't respond. Nothing was saved. Try again in a moment." }] };
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from your company by email. They lose access on their very next call, even with an unexpired token, and their saved connections to this company are revoked. Only company admins may use it; for a member it returns a permission error, so don't retry. You can't remove yourself. Confirm with the user before calling: it can't be undone (they would need a new invitation).",
      inputSchema: z.strictObject({
        email: emailSchema.describe("The email address of the person to remove from your company."),
      }),
      outputSchema: z.object({
        email: z.string(),
        removed: z.boolean(),
        revokedRefreshTokens: z.number().int().describe("Saved connections (refresh tokens) to this company that were revoked."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      const refused = adminOnly(ctx, "remove people from the company");
      if (refused !== null) return refused;

      // The same answer whether the address has no account at all or belongs
      // to someone outside this company: an admin learns nothing about other
      // companies' people.
      const notHere = { isError: true, content: [{ type: "text" as const, text: `${email} isn't a member of your company. Nothing was changed.` }] };
      try {
        const db = await adapter();
        const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
        if (user === null) return notHere;
        if (user.id === ctx.userId) {
          return { isError: true, content: [{ type: "text", text: "You can't remove yourself. Ask another admin of your company to do it. Nothing was changed." }] };
        }
        const member = await db.findOne<MemberRow>({
          model: "member",
          where: [
            { field: "organizationId", value: ctx.orgId },
            { field: "userId", value: user.id },
          ],
        });
        if (member === null) return notHere;

        await db.delete({
          model: "member",
          where: [
            { field: "id", value: member.id },
            { field: "organizationId", value: ctx.orgId },
          ],
        });
        // Membership is re-read on every /mcp request, so the removal already
        // counts. Also revoke the person's saved connections to THIS company
        // (tokens and consents carry the company as referenceId), so no
        // client can refresh into it, and close their open invitations here.
        const ofThisCompany = [
          { field: "userId", value: user.id },
          { field: "referenceId", value: ctx.orgId },
        ];
        const revokedRefreshTokens = await db.deleteMany({ model: "oauthRefreshToken", where: ofThisCompany });
        await db.deleteMany({ model: "oauthAccessToken", where: ofThisCompany });
        await db.deleteMany({ model: "oauthConsent", where: ofThisCompany });
        await db.deleteMany({
          model: "invitation",
          where: [
            { field: "organizationId", value: ctx.orgId },
            { field: "email", value: email },
          ],
        });

        return {
          content: [{ type: "text", text: `Removed ${email} from your company. They lose access on their next call; ${revokedRefreshTokens} saved connection(s) revoked.` }],
          structuredContent: { email, removed: true, revokedRefreshTokens },
        };
      } catch (error) {
        console.error("remove_member failed:", error instanceof Error ? error.message : "unknown error", { orgId: ctx.orgId, requestId: ctx.requestId });
        return { isError: true, content: [{ type: "text", text: "Couldn't remove the member: the sign-in database didn't respond. Try again in a moment, then check with list_company_members." }] };
      }
    },
  );
}
