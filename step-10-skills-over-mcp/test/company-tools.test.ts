import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connect, type Connection, refresh } from "./auth-flow";
import { asUser, callTool, mcpRequest } from "./mcp-client";

// Prompt 5: company settings, list_my_companies, invite_member and remove_member.

interface Settings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

let admin: Connection; // admin of company A
let member: Connection; // member of company A (and admin of their own personal company)
let n = 9000;

async function addMember(orgId: string, userId: string, role: "member" | "admin") {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

beforeAll(async () => {
  admin = await connect(`settings-admin-${crypto.randomUUID().slice(0, 6)}@example.com`);
  const first = await connect(`settings-member-${crypto.randomUUID().slice(0, 6)}@example.com`);
  await addMember(admin.orgId, first.userId, "member");
  member = await connect(first.email, { existingAccount: true, chooseCompany: () => admin.orgId });
}, 120_000);

describe("list_my_companies", () => {
  it("lists every company the user belongs to, marks the current one, and shows no IDs", async () => {
    const response = await callTool<{ companies: { name: string; role: string; current: boolean }[]; howToSwitch: string }>(
      n++,
      "list_my_companies",
      {},
      asUser(member.token),
    );
    const companies = response.result?.structuredContent?.companies ?? [];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toHaveLength(1);
    expect(companies.find((c) => c.current)?.role).toBe("member");
    expect(response.result?.structuredContent?.howToSwitch).toContain("reconnect");
    expect(JSON.stringify(response.result)).not.toContain(admin.orgId);
  });
});

describe("company settings", () => {
  const key = () => `org:${admin.orgId}:settings`;

  it("says plainly when no settings are set yet, instead of inventing defaults", async () => {
    const response = await callTool<{ configured: boolean }>(n++, "get_company_settings", {}, asUser(member.token));
    expect(response.result?.structuredContent?.configured).toBe(false);
    expect(response.result?.content[0]?.text).toContain("hasn't set its settings");
  });

  it("refuses an update from a member with a 403-style error", async () => {
    const response = await callTool(n++, "update_company_settings", { currency: "USD" }, asUser(member.token));
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Forbidden (403)");
  });

  it("needs all three values the first time", async () => {
    const response = await callTool(n++, "update_company_settings", { currency: "PKR" }, asUser(admin.token));
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("all three");
  });

  it("lets an admin save them, caches them under org:<orgId>:settings, and clears the cache on update", async () => {
    const saved = await callTool<{ settings: Settings }>(
      n++,
      "update_company_settings",
      { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 },
      asUser(admin.token),
    );
    expect(saved.result?.structuredContent?.settings).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 250000 });

    const read = await callTool<{ configured: boolean; settings: Settings }>(n++, "get_company_settings", {}, asUser(member.token));
    expect(read.result?.structuredContent).toMatchObject({ configured: true, settings: { currency: "PKR", fiscalYearStartMonth: 7 } });
    expect(await env.CACHE.get(key(), "json")).toMatchObject({ currency: "PKR" });

    const changed = await callTool<{ settings: Settings }>(n++, "update_company_settings", { sales_threshold: 300000.5 }, asUser(admin.token));
    expect(changed.result?.structuredContent?.settings).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 300000.5 });
    expect(await env.CACHE.get(key())).toBeNull();

    const reread = await callTool<{ settings: Settings }>(n++, "get_company_settings", {}, asUser(member.token));
    expect(reread.result?.structuredContent?.settings.salesThreshold).toBe(300000.5);
  });

  it("rejects values outside the schema", async () => {
    for (const args of [{ currency: "XYZ" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { org_id: "other" }]) {
      const response = await callTool(n++, "update_company_settings", args, asUser(admin.token));
      expect(response.result?.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

// Signs a person in with a browser session (cookie), as the accept page does.
async function browserSession(email: string, create: boolean): Promise<string> {
  const path = create ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
  const body = create ? { name: email, email, password: "correct horse battery staple" } : { email, password: "correct horse battery staple" };
  const response = await exports.default.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json", "cf-connecting-ip": `198.51.100.${n % 250}` },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function accept(cookie: string, invitationId: string): Promise<Response> {
  return exports.default.fetch(
    new Request("http://localhost/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ invitationId }),
    }),
  );
}

describe("invite_member", () => {
  it("is refused to a member", async () => {
    const response = await callTool(n++, "invite_member", { email: "someone@example.com" }, asUser(member.token));
    expect(response.result?.content[0]?.text).toContain("Forbidden (403)");
  });

  it("creates one open invitation per address, accepted only by that address once it is verified", async () => {
    const email = `invitee-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const invited = await callTool<{ acceptUrl: string; alreadyInvited: boolean }>(n++, "invite_member", { email: email.toUpperCase() }, asUser(admin.token));
    const url = new URL(invited.result?.structuredContent?.acceptUrl ?? "http://x");
    expect(url.pathname).toBe("/accept-invitation");
    const invitationId = url.searchParams.get("id") ?? "";
    expect(invited.result?.structuredContent?.alreadyInvited).toBe(false);

    const again = await callTool<{ acceptUrl: string; alreadyInvited: boolean }>(n++, "invite_member", { email }, asUser(admin.token));
    expect(again.result?.structuredContent).toMatchObject({ alreadyInvited: true, acceptUrl: url.toString() });

    // The accept page exists.
    const page = await exports.default.fetch(new Request(url, { headers: { Host: "localhost" } }));
    expect(page.status).toBe(200);

    // Someone else, signed in with another address, can't accept it.
    const stranger = await browserSession(`stranger-${crypto.randomUUID().slice(0, 6)}@example.com`, true);
    expect((await accept(stranger, invitationId)).status).toBe(403);

    // The invited address, not yet verified (this server sends no email): refused.
    const invitee = await browserSession(email, true);
    expect((await accept(invitee, invitationId)).status).toBe(403);

    // Once an operator marks the address verified, it works.
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?1").bind(email).run();
    const fresh = await browserSession(email, false);
    const accepted = await accept(fresh, invitationId);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const row = await env.AUTH_DB.prepare(
      "SELECT member.role FROM member JOIN user ON user.id = member.userId WHERE user.email = ?1 AND member.organizationId = ?2",
    )
      .bind(email, admin.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");
  });

  it("won't invite someone who is already in the company", async () => {
    const response = await callTool(n++, "invite_member", { email: member.email }, asUser(admin.token));
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("already in your company");
  });
});

describe("remove_member", () => {
  it("is refused to a member, and an admin can't remove themselves", async () => {
    const asMember = await callTool(n++, "remove_member", { email: admin.email }, asUser(member.token));
    expect(asMember.result?.content[0]?.text).toContain("Forbidden (403)");
    const self = await callTool(n++, "remove_member", { email: admin.email }, asUser(admin.token));
    expect(self.result?.content[0]?.text).toContain("can't remove yourself");
  });

  it("gives the same answer for an unknown address and for someone in another company", async () => {
    const outsider = await connect(`outsider-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const unknown = await callTool(n++, "remove_member", { email: "nobody-at-all@example.com" }, asUser(admin.token));
    const other = await callTool(n++, "remove_member", { email: outsider.email }, asUser(admin.token));
    expect(unknown.result?.content[0]?.text?.replace("nobody-at-all@example.com", "X")).toBe(other.result?.content[0]?.text?.replace(outsider.email, "X"));
    // And the outsider is untouched in their own company.
    expect((await callTool(n++, "list_my_companies", {}, asUser(outsider.token))).result?.isError).toBeFalsy();
  });

  it("removes a member: their next call is refused and their refresh token no longer works", async () => {
    const removed = await callTool<{ removed: boolean; revokedRefreshTokens: number }>(n++, "remove_member", { email: member.email }, asUser(admin.token));
    expect(removed.result?.structuredContent).toMatchObject({ removed: true });
    expect(removed.result?.structuredContent?.revokedRefreshTokens).toBeGreaterThanOrEqual(1);

    const next = await asUser(member.token)(mcpRequest(n++, "tools/list", {}));
    expect(next.status).toBe(403);
    await next.text();
    const refreshed = await refresh(member.refreshToken);
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
    await refreshed.text();
  });
});
