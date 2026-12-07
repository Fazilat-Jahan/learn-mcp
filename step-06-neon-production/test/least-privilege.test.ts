import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { attempt, connectClient, withTestDb } from "./db";

// The database side of prompts 3 and 6, checked in Postgres's own catalog on
// the test branch (built from the same migrations as dev-06 and step-06).

const CONNECTOR = "stockroom_connector";
const BUSINESS = ["customers", "categories", "products", "orders", "order_items"];

// Every table in public and staging that has an org_id column: the tables
// row-level security must cover. Found from the catalog, so a table added in a
// later migration is checked without anyone remembering to list it here.
const TENANT_TABLES_SQL = `
  SELECT format('%I.%I', n.nspname, c.relname) AS name
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
  WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
  ORDER BY 1`;

async function catalog<Row extends object>(sql: string, params: unknown[] = []): Promise<Row[]> {
  return withTestDb(async (c) => (await c.query<Row & Record<string, unknown>>(sql, params)).rows);
}

describe("the connector role (prompt 3)", () => {
  it("exists, can log in, and has no BYPASSRLS, superuser or role-making rights", async () => {
    const [role] = await catalog<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolcanlogin: boolean }>(
      "SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = $1",
      [CONNECTOR],
    );
    expect(role).toBeDefined();
    // The one that matters most: with BYPASSRLS every policy is skipped.
    expect(role?.rolbypassrls).toBe(false);
    expect(role).toMatchObject({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true });
  });

  it("is not a member of any role, so it inherits nothing (not neon_superuser, which has BYPASSRLS)", async () => {
    const memberOf = await catalog<{ rolname: string }>(
      `SELECT g.rolname FROM pg_auth_members AS m
       JOIN pg_roles AS g ON g.oid = m.roleid JOIN pg_roles AS r ON r.oid = m.member
       WHERE r.rolname = $1`,
      [CONNECTOR],
    );
    expect(memberOf).toEqual([]);
  });

  it("is the role the Worker's HYPERDRIVE binding signs in as", async () => {
    const client = await connectClient(env.HYPERDRIVE.connectionString);
    try {
      const { rows } = await client.query<{ who: string }>("SELECT current_user AS who");
      expect(rows[0]?.who).toBe(CONNECTOR);
    } finally {
      await client.end();
    }
  });

  it("owns nothing and can't change the schema", async () => {
    const owned = await catalog<{ relname: string }>("SELECT relname FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)", [CONNECTOR]);
    expect(owned).toEqual([]);

    const client = await connectClient(env.HYPERDRIVE.connectionString);
    try {
      await client.query("BEGIN");
      // 42501 = insufficient privilege.
      expect(await attempt(client, "CREATE TABLE public.sneaky (id int)")).toBe("42501");
      expect(await attempt(client, "CREATE TABLE staging.sneaky (id int)")).toBe("42501");
      expect(await attempt(client, "ALTER TABLE orders ADD COLUMN sneaky int")).toBe("42501");
      expect(await attempt(client, "DROP TABLE order_items")).toBe("42501");
      expect(await attempt(client, "ALTER TABLE orders DISABLE ROW LEVEL SECURITY")).toBe("42501");
      expect(await attempt(client, "DROP POLICY tenant_isolation ON orders")).toBe("42501");
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });

  it("has exactly the table rights it needs: read and write the business tables, read the spreadsheet, nothing else", async () => {
    const grants = await catalog<{ table: string; rights: string }>(
      `SELECT table_schema || '.' || table_name AS table, string_agg(privilege_type, ',' ORDER BY privilege_type) AS rights
       FROM information_schema.role_table_grants WHERE grantee = $1
       GROUP BY 1 ORDER BY 1`,
      [CONNECTOR],
    );
    expect(grants).toEqual([
      ...BUSINESS.sort().map((t) => ({ table: `public.${t}`, rights: "DELETE,INSERT,SELECT,UPDATE" })),
      { table: "staging.flat_sales", rights: "SELECT" },
    ]);
  });
});

describe("row-level security (prompt 6)", () => {
  it("is enabled AND forced on every table that has an org_id", async () => {
    const tables = await catalog<{ name: string; enabled: boolean; forced: boolean }>(
      `SELECT t.name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
       FROM (${TENANT_TABLES_SQL}) AS t JOIN pg_class AS c ON c.oid = t.name::regclass ORDER BY 1`,
    );
    expect(tables.length).toBe(10);
    for (const t of tables) expect(t, t.name).toMatchObject({ enabled: true, forced: true });
  });

  it("has one policy per table, for all commands and all roles, with the same company rule in USING and WITH CHECK", async () => {
    const policies = await catalog<{ name: string; policies: number; cmd: string; roles: string[]; qual: string; with_check: string | null; permissive: string }>(
      `SELECT t.name, count(*) OVER (PARTITION BY t.name)::int AS policies, p.cmd, p.roles::text[] AS roles,
              p.qual, p.with_check, p.permissive
       FROM (${TENANT_TABLES_SQL}) AS t
       JOIN pg_policies AS p ON format('%I.%I', p.schemaname, p.tablename) = t.name
       ORDER BY 1`,
    );
    expect(policies.length).toBe(10);
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect(p, p.name).toMatchObject({ policies: 1, cmd: "ALL", roles: ["public"], permissive: "PERMISSIVE", qual: rule, with_check: rule });
    }
  });
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  it("lets neither the owner nor the connector TRUNCATE any table", async () => {
    const truncatable = await catalog<{ role: string; table: string }>(
      `SELECT r.role, format('%I.%I', n.nspname, c.relname) AS table
       FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       CROSS JOIN (VALUES (current_user::text), ($1)) AS r(role)
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
         AND has_table_privilege(r.role, c.oid, 'TRUNCATE')`,
      [CONNECTOR],
    );
    expect(truncatable).toEqual([]);
  });

  it("gives the connector no SECURITY DEFINER function, and not copy_demo_company", async () => {
    const callable = await catalog<{ fn: string; definer: boolean }>(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer
       FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
         AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR],
    );
    expect(callable.filter((f) => f.definer)).toEqual([]);
    expect(callable.map((f) => f.fn)).not.toContain("copy_demo_company(text)");
  });

  it("lets the connector read no view that isn't security_invoker, and no materialized view", async () => {
    const readable = await catalog<{ name: string; kind: string; invoker: boolean }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind::text AS kind,
              coalesce('security_invoker=true' = ANY (c.reloptions) OR 'security_invoker=on' = ANY (c.reloptions), false) AS invoker
       FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege($1, c.oid, 'SELECT')`,
      [CONNECTOR],
    );
    expect(readable.filter((v) => v.kind === "m" || !v.invoker)).toEqual([]);
  });
});
