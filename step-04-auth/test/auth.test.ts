import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/auth/auth";
import type { Note, NoteSummary } from "../src/notes/store";
import { connect, decodeJwt, DeniedConsent, ORIGIN, refresh, RESOURCE, type Connection } from "./auth-flow";
import { asUser, callTool, listTools, mcpRequest } from "./mcp-client";

const get = (path: string) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { headers: { Host: "localhost" } }));

describe("discovery: how Claude and ChatGPT find the sign-in", () => {
  it("answers /mcp without a token with 401 and a pointer to the resource metadata", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    await response.text();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects a token that isn't one of ours", async () => {
    const fake = `${btoa('{"alg":"HS256"}')}.${btoa('{"sub":"x"}')}.c2lnbmF0dXJl`;
    const response = await asUser(fake)(mcpRequest(2, "tools/list", {}));
    await response.text();
    expect(response.status).toBe(401);
  });

  it("serves protected-resource metadata naming this server and its auth server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      const metadata = (await response.json()) as { resource: string; authorization_servers: string[]; scopes_supported?: string[] };
      expect(metadata.resource).toBe(RESOURCE);
      expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
      expect(metadata.scopes_supported).toEqual(["notes"]);
    }
  });

  it("serves authorization-server metadata with CIMD preferred and DCR as fallback", async () => {
    for (const path of ["/.well-known/oauth-authorization-server/api/auth", "/.well-known/oauth-authorization-server"]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      const metadata = (await response.json()) as Record<string, unknown>;
      expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
      expect(metadata.client_id_metadata_document_supported).toBe(true);
      expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
      expect(metadata.code_challenge_methods_supported).toContain("S256");
    }
  });

  it("serves the sign-in pages", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Security-Policy")).toContain("script-src 'nonce-");
      await response.text();
    }
  });
});

describe("signing in", () => {
  let alice: Connection;
  beforeAll(async () => {
    alice = await connect("alice-signin@example.com");
  });

  it("issues a token for this server, carrying the user and the company they chose", () => {
    const claims = decodeJwt(alice.token);
    // The audience names this MCP server (and, because `openid` was asked
    // for, the userinfo endpoint too). /mcp rejects tokens without it.
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect(claims.sub).toBe(alice.userId);
    expect(claims[ORG_CLAIM]).toBe(alice.orgId);
  });

  it("gives a new user a personal company in which they are the admin", async () => {
    const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2")
      .bind(alice.userId, alice.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("gives a user who belongs to no company a new personal company when they sign in again", async () => {
    const lonely = await connect("lonely@example.com");
    // Removed from every company, e.g. because creating it at sign-up failed
    // or an admin removed them.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?1").bind(lonely.userId).run();
    const again = await connect("lonely@example.com", { existingAccount: true });
    expect(again.orgId).not.toBe(lonely.orgId); // a fresh company, not the old one
    const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2")
      .bind(again.userId, again.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("lets the token call tools", async () => {
    const tools = await listTools(asUser(alice.token));
    expect(tools.map((t) => t.name)).toContain("list_notes");
  });

  it("refuses the ID token at /mcp: it is signed with the same key, but issued to the client, not to this server", async () => {
    expect([decodeJwt(alice.idToken).aud].flat()).not.toContain(RESOURCE);
    const response = await asUser(alice.idToken)(mcpRequest(3, "tools/list", {}));
    await response.text();
    expect(response.status).toBe(401);
  });

  it("swaps the refresh token for a new access token that still names the same company", async () => {
    const response = await refresh(alice.refreshToken);
    const body = (await response.json()) as { access_token: string };
    expect(response.status).toBe(200);
    expect(decodeJwt(body.access_token)[ORG_CLAIM]).toBe(alice.orgId);
    const tools = await listTools(asUser(body.access_token));
    expect(tools.map((t) => t.name)).toContain("list_notes");
  });

  it("sends the user back to the app with access_denied when they click Deny", async () => {
    const attempt = connect("denies-access@example.com", { deny: true });
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeniedConsent);
    const callback = (error as DeniedConsent).callback;
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("code")).toBeNull();
  });
});

describe("tenant and user isolation", () => {
  // Alice is the admin of her company. Bob joins Alice's company as a member.
  // Carol has her own company. Bob and Carol each try to reach Alice's notes.
  let alice: Connection;
  let bob: Connection;
  let carol: Connection;
  let aliceNote: Note;
  let n = 1000;

  beforeAll(async () => {
    alice = await connect("alice@example.com");
    // Bob signs up (getting his own personal company), then is added to
    // Alice's company as a plain member, as an invitation would do.
    const bobFirst = await connect("bob@example.com");
    await env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)",
    )
      .bind(crypto.randomUUID(), alice.orgId, bobFirst.userId, new Date().toISOString())
      .run();
    // He reconnects and this time chooses Alice's company.
    bob = await connect("bob@example.com", { existingAccount: true, chooseCompany: () => alice.orgId });
    carol = await connect("carol@example.com");

    const created = await callTool<Note>(n++, "create_note", { account: "Karachi Foods", text: "Alice's private note" }, asUser(alice.token));
    aliceNote = created.result!.structuredContent!;
  });

  it("stores each note under the company and user prefix", async () => {
    const value = await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${aliceNote.id}`);
    expect(value).not.toBeNull();
  });

  it("lets Alice read her own note", async () => {
    const read = await callTool<Note>(n++, "get_note", { id: aliceNote.id }, asUser(alice.token));
    expect(read.result?.structuredContent?.text).toBe("Alice's private note");
  });

  for (const who of ["bob (same company)", "carol (other company)"] as const) {
    it(`doesn't let ${who} read, list, attach or delete Alice's note`, async () => {
      const intruder = asUser(who.startsWith("bob") ? bob.token : carol.token);

      const read = await callTool<Note>(n++, "get_note", { id: aliceNote.id }, intruder);
      expect(read.result?.isError).toBe(true);
      expect(read.result?.structuredContent).toBeUndefined();

      const listed = await callTool<{ notes: NoteSummary[] }>(n++, "list_notes", {}, intruder);
      expect(listed.result?.structuredContent?.notes.map((x) => x.id)).not.toContain(aliceNote.id);

      const attached = await intruder(mcpRequest(n++, "resources/read", { uri: `note://${aliceNote.id}` }, `note://${aliceNote.id}`));
      const body = (await attached.json()) as { error?: { code: number } };
      expect(body.error?.code).toBe(-32602); // not found

      const deleted = await callTool(n++, "delete_note", { id: aliceNote.id }, intruder);
      expect(deleted.result?.isError).toBe(true);
    });
  }

  it("still has Alice's note after the attempts", async () => {
    const read = await callTool<Note>(n++, "get_note", { id: aliceNote.id }, asUser(alice.token));
    expect(read.result?.structuredContent?.id).toBe(aliceNote.id);
  });

  it("lets an admin list the company's members", async () => {
    const response = await callTool<{ members: { email: string; role: string }[] }>(n++, "list_company_members", {}, asUser(alice.token));
    expect(response.result?.isError).toBeFalsy();
    const members = response.result?.structuredContent?.members ?? [];
    expect(members.map((m) => [m.email, m.role]).sort()).toEqual([
      ["alice@example.com", "admin"],
      ["bob@example.com", "member"],
    ]);
    // Carol is in another company, so she never appears.
    expect(members.map((m) => m.email)).not.toContain("carol@example.com");
  });

  it("refuses the admin tool to a member with a clear 403-style error", async () => {
    const response = await callTool(n++, "list_company_members", {}, asUser(bob.token));
    expect(response.error).toBeUndefined(); // a tool error the model can explain, not a crash
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Forbidden (403)");
    expect(response.result?.structuredContent).toBeUndefined();
  });

  it("re-reads the role on every request: a promotion works at once, with the same token", async () => {
    await setRole(bob, "admin");
    const promoted = await callTool(n++, "list_company_members", {}, asUser(bob.token));
    expect(promoted.result?.isError).toBeFalsy();
    await setRole(bob, "member");
    const demoted = await callTool(n++, "list_company_members", {}, asUser(bob.token));
    expect(demoted.result?.isError).toBe(true);
  });

  it("refuses to refresh the token of a member who was removed from the company", async () => {
    // A user is removed from their company after connecting, as an admin would.
    const removed = await connect("removed-before-refresh@example.com");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?1 AND organizationId = ?2")
      .bind(removed.userId, removed.orgId)
      .run();
    const response = await refresh(removed.refreshToken);
    const body = await response.text();
    // A proper OAuth error the client understands, not a server crash.
    expect(response.status, body).toBe(400);
    expect(JSON.parse(body)).toMatchObject({ error: "invalid_grant" });
    expect(body).not.toContain("access_token");
  });

  it("refuses a removed member on their next call, even with an unexpired token", async () => {
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?1 AND organizationId = ?2").bind(bob.userId, alice.orgId).run();
    const response = await asUser(bob.token)(mcpRequest(n++, "tools/list", {}));
    const body = (await response.json()) as { error?: { message: string } };
    expect(response.status).toBe(403);
    expect(body.error?.message).toContain("no longer a member");
  });
});

async function setRole(who: Connection, role: string): Promise<void> {
  // Only in the company this connection is for (Bob also has his own company).
  await env.AUTH_DB.prepare("UPDATE member SET role = ?1 WHERE userId = ?2 AND organizationId = ?3")
    .bind(role, who.userId, who.orgId)
    .run();
}
