import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { connect, type Connection } from "../auth-flow";
import { connectClient } from "../db";

// Two companies for the cross-tenant suite, one on each tier:
//
//   A  shared tier: rows in the shared database, kept apart by row-level security;
//   B  dedicated (enterprise) tier: a tenants row sends it to HYPERDRIVE_ENTERPRISE,
//      and its rows live ONLY in the dedicated database.
//
// Every name in B ends with B_MARK, and B's quantities are 7 times A's, so any
// text or total of B's that reaches A is caught by a substring search.

export const B_MARK = "[dedicated-B-only]";
export const B_ONLY_EMAIL = "secret-buyer@dedicated-b.example";

export interface Tenants {
  a: Connection; // admin of A
  b: Connection; // admin of B
  bMember: Connection; // a member of B, removed by one of the tests
  bMemberOfA: Connection; // a user in A AND B, connected to A
}

type Db = "shared" | "dedicated";
const URLS: Record<Db, () => string> = {
  shared: () => env.OWNER_DATABASE_URL,
  dedicated: () => env.OWNER_ENTERPRISE_DATABASE_URL,
};

// As the OWNER (BYPASSRLS on Neon): for setup and for checking where rows are.
export async function asOwner<T>(db: Db, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await connectClient(URLS[db]());
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// One transaction with the company set, as forTenant and the seed script do.
async function inCompany(db: Db, orgId: string, work: (client: Client) => Promise<void>): Promise<void> {
  await asOwner(db, async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await work(c);
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    }
  });
}

export async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function setUpTenants(): Promise<Tenants> {
  const tag = crypto.randomUUID().slice(0, 6);
  const a = await connect(`tenant-a-${tag}@example.com`);
  const b = await connect(`tenant-b-${tag}@example.com`);

  // Place B on the dedicated tier BEFORE its first /mcp call, so no placement
  // is cached for it yet. Only the owner can write the tenants catalog.
  await inCompany("shared", b.orgId, async (c) => {
    await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [b.orgId]);
  });

  // A's data in the shared database; B's ONLY in the dedicated one.
  await inCompany("shared", a.orgId, async (c) => {
    await c.query("SELECT copy_demo_company($1)", [a.orgId]);
  });
  await inCompany("dedicated", b.orgId, async (c) => {
    await c.query("SELECT copy_demo_company($1)", [b.orgId]);
    await c.query("UPDATE customers SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE products SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE categories SET name = name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE staging.flat_sales SET customer_name = customer_name || ' ' || $2 WHERE org_id = $1", [b.orgId, B_MARK]);
    await c.query("UPDATE order_items SET quantity = quantity * 7 WHERE org_id = $1", [b.orgId]);
    await c.query("UPDATE customers SET email = $2 WHERE org_id = $1 AND email = 'orders@almadina-mart.example'", [b.orgId, B_ONLY_EMAIL]);
    await c.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'AED', 4, 999999, $2)",
      [b.orgId, b.userId],
    );
  });

  const memberFirst = await connect(`tenant-bm-${tag}@example.com`);
  await addMember(b.orgId, memberFirst.userId, "member");
  const bMember = await connect(memberFirst.email, { existingAccount: true, chooseCompany: () => b.orgId });

  // Someone in BOTH companies, whose connection was made for A.
  const bothFirst = await connect(`tenant-both-${tag}@example.com`);
  await addMember(a.orgId, bothFirst.userId, "member");
  await addMember(b.orgId, bothFirst.userId, "member");
  const bMemberOfA = await connect(bothFirst.email, { existingAccount: true, chooseCompany: () => a.orgId });

  return { a, b, bMember, bMemberOfA };
}
