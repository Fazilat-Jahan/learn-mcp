import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ORG_CLAIM } from "../src/auth/auth";
import { connectionFor } from "../src/db/router";
import {
  parseTenantEnvelope,
  resolveTenant,
  SHARED_PLACEMENT,
  type TenantContext,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../src/tenant";
import { connect, type Connection } from "./auth-flow";
import { TEST_TENANT } from "./fixtures";
import { asUser, callTool, mcpRequest } from "./mcp-client";

// The tenant module (prompt 3): one context per request, from the verified
// token and the member table, and the tenant-scoped helpers later steps use.

const ctx: TenantContext = { ...TEST_TENANT, orgId: "orgA1", userId: "userA1", requestId: "req-1" };

describe("tenant-scoped helpers", () => {
  it("builds KV keys that start with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA1:settings");
    expect(tenantKey(ctx, "cache", "report.v2")).toBe("org:orgA1:cache:report.v2");
  });

  it("refuses key parts that could forge another company's prefix, and empty keys", () => {
    expect(() => tenantKey(ctx, "x:org:orgB2:settings")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "orgA1:evil" }, "settings")).toThrow();
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey({ orgId: "orgA1" }, "settings")).not.toBe(tenantKey({ orgId: "orgB2" }, "settings"));
  });

  it("names Durable Objects per user, or per company", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA1:user:userA1");
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA1");
    expect(() => tenantObjectName({ orgId: "orgA1", userId: "u:1" })).toThrow();
  });

  it("builds a tenant envelope from the context, and checks one on the way in", () => {
    const envelope = tenantEnvelope(ctx);
    expect(envelope).toEqual({ orgId: "orgA1", userId: "userA1", requestId: "req-1" });
    expect(parseTenantEnvelope(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
    expect(() => parseTenantEnvelope({ orgId: "orgA1" })).toThrow();
    expect(() => parseTenantEnvelope({ ...envelope, role: "admin" })).toThrow();
  });
});

describe("resolving the tenant context", () => {
  const claims = (sub: string, org: string) => ({ sub, [ORG_CLAIM]: org });

  it("fails closed (503) when the company's database can't be looked up", async () => {
    const who = await connect(`placement-${crypto.randomUUID().slice(0, 6)}@example.com`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await resolveTenant(claims(who.userId, who.orgId), {
      authDb: env.AUTH_DB,
      placementOf: () => Promise.reject(new Error("Neon down")),
    });
    expect(result).toMatchObject({ ok: false, status: 503 });
  });

  it("refuses (403) a user who isn't a member of the company named in the token", async () => {
    const result = await resolveTenant(claims("nobody", "no-such-org"), { authDb: env.AUTH_DB, placementOf: async () => SHARED_PLACEMENT });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("resolves company, user, current role, tier and a request ID", async () => {
    const who = await connect(`resolve-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const result = await resolveTenant(claims(who.userId, who.orgId), { authDb: env.AUTH_DB, placementOf: async () => SHARED_PLACEMENT });
    expect(result.ok && result.tenant).toMatchObject({ orgId: who.orgId, userId: who.userId, role: "admin", tier: "shared", databaseBinding: null });
    expect(result.ok && result.tenant.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the tenant router's choice of database", () => {
  const shared = { connectionString: "postgres://shared" } as Hyperdrive;
  const dedicated = { connectionString: "postgres://enterprise" } as Hyperdrive;

  it("sends a shared company to the shared database and a dedicated one to its own", () => {
    const bindings = { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: dedicated };
    expect(connectionFor(bindings, { orgId: "a", tier: "shared", databaseBinding: null })).toBe("postgres://shared");
    expect(connectionFor(bindings, { orgId: "b", tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" })).toBe("postgres://enterprise");
  });

  it("never falls back to the shared database for a dedicated company", () => {
    expect(() => connectionFor({ HYPERDRIVE: shared }, { orgId: "b", tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" })).toThrow();
    // A binding outside the allowlist, or a mismatched tier, fails closed too.
    const bogus = { orgId: "b", tier: "dedicated", databaseBinding: "HYPERDRIVE" } as unknown as TenantContext;
    expect(() => connectionFor({ HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: dedicated }, bogus)).toThrow();
    expect(() => connectionFor({ HYPERDRIVE: shared }, { orgId: "a", tier: "shared", databaseBinding: "HYPERDRIVE_ENTERPRISE" })).toThrow();
  });
});

describe("negative tests at the /mcp gate", () => {
  let admin: Connection;
  let n = 7000;

  beforeAll(async () => {
    admin = await connect(`demote-${crypto.randomUUID().slice(0, 6)}@example.com`);
  }, 60_000);

  it("a demoted admin loses the admin tool on the next call, with the same token", async () => {
    const before = await callTool(n++, "list_company_members", {}, asUser(admin.token));
    expect(before.result?.isError).toBeFalsy();

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?1 AND organizationId = ?2").bind(admin.userId, admin.orgId).run();
    const after = await callTool(n++, "list_company_members", {}, asUser(admin.token));
    expect(after.result?.isError).toBe(true);
    expect(after.result?.content[0]?.text).toContain("Forbidden (403)");
  });

  it("refuses a tool argument that names another company", async () => {
    const response = await callTool(n++, "list_company_members", { org_id: "some-other-company" }, asUser(admin.token));
    expect(response.result?.isError).toBe(true);
    expect(response.result?.structuredContent).toBeUndefined();
  });

  it("a removed member's unexpired token is refused at the gate (403)", async () => {
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?1 AND organizationId = ?2").bind(admin.userId, admin.orgId).run();
    const response = await asUser(admin.token)(mcpRequest(n++, "tools/list", {}));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});
