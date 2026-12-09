import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { databaseError } from "./shared";

// The five normalized tables, in the order a reader meets them. The staging
// tables (the old spreadsheet and the in-between forms) and the migration log
// are left out: they aren't where business answers come from.
export const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

const inputSchema = z.strictObject({
  table: z
    .enum(SALES_TABLES, { error: `table must be one of: ${SALES_TABLES.join(", ")}.` })
    .optional()
    .describe("Describe only this table. Leave it out to describe all five."),
});

const columnSchema = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres type, such as integer, text, date or numeric(10,2)."),
  nullable: z.boolean().describe("False when the column is NOT NULL."),
  description: z.string().nullable(),
});

const foreignKeySchema = z.object({
  columns: z.array(z.string()),
  references: z.object({ table: z.string(), columns: z.array(z.string()) }),
});

const tableSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  rowsInYourCompany: z.number().int().describe("How many rows of this table belong to the caller's company."),
  columns: z.array(columnSchema),
  primaryKey: z.array(z.string()),
  foreignKeys: z.array(foreignKeySchema),
  unique: z.array(z.array(z.string())).describe("Each set of columns whose values must be unique together."),
  checks: z.array(z.string()).describe("CHECK constraints, as Postgres prints them."),
});

const outputSchema = z.object({
  tables: z.array(tableSchema),
  note: z.string(),
});

type TableDescription = z.infer<typeof tableSchema>;

interface ColumnRow {
  table: string;
  column: string;
  type: string;
  nullable: boolean;
  description: string | null;
}

interface ConstraintRow {
  table: string;
  kind: "p" | "f" | "u" | "c";
  columns: string[];
  ref_table: string | null;
  ref_columns: string[];
  definition: string;
}

// Postgres's own catalog, so the answer is always the schema as it really is,
// not a copy that can drift. Only the five named tables in the public schema.
const TABLES_SQL = `
  SELECT c.relname AS table, obj_description(c.oid, 'pg_class') AS description
  FROM pg_class AS c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname = ANY($1::text[])`;

const COLUMNS_SQL = `
  SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
         NOT a.attnotnull AS nullable, col_description(c.oid, a.attnum) AS description
  FROM pg_attribute AS a
  JOIN pg_class AS c ON c.oid = a.attrelid
  WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
    AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum`;

// conkey and confkey are arrays of column numbers; the subqueries turn them
// into column names in key order.
const CONSTRAINTS_SQL = `
  SELECT c.relname AS table, con.contype::text AS kind,
         ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, n)
               JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.n) AS columns,
         ref.relname AS ref_table,
         ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, n)
               JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.n) AS ref_columns,
         pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint AS con
  JOIN pg_class AS c ON c.oid = con.conrelid
  LEFT JOIN pg_class AS ref ON ref.oid = con.confrelid
  WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
    AND con.contype IN ('p', 'f', 'u', 'c')
  ORDER BY c.relname, con.contype, con.conname`;

// Counted for the caller's company only ($1 is the company from the verified
// token). The table names are fixed text in this file, never input.
const COUNTS_SQL = SALES_TABLES.map(
  (t) => `SELECT '${t}' AS table, count(*)::int AS rows FROM ${t} WHERE org_id = $1`,
).join(" UNION ALL ");

export function registerDescribeSchema(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the sales data is organized: the tables customers, categories, products, orders and order_items, their columns and types, primary keys, foreign keys (how the tables link), unique and CHECK constraints, and how many rows your company has in each. Use it when the user asks what data exists, how the tables relate, or why the design is normalized. It reads only. It doesn't answer business questions: use answer_business_question for those.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ table }) => {
      const names = table === undefined ? [...SALES_TABLES] : [table];
      let tables: TableDescription[];
      try {
        tables = await db.forTenant(ctx, async (query) => {
          const meta = await query<{ table: string; description: string | null }>(TABLES_SQL, [names]);
          const columns = await query<ColumnRow>(COLUMNS_SQL, [names]);
          const constraints = await query<ConstraintRow>(CONSTRAINTS_SQL, [names]);
          const counts = await query<{ table: string; rows: number }>(COUNTS_SQL, [ctx.orgId]);
          return names.map((name) => {
            const own = constraints.filter((c) => c.table === name);
            return {
              name,
              description: meta.find((m) => m.table === name)?.description ?? null,
              rowsInYourCompany: counts.find((c) => c.table === name)?.rows ?? 0,
              columns: columns
                .filter((c) => c.table === name)
                .map((c) => ({ name: c.column, type: c.type, nullable: c.nullable, description: c.description })),
              primaryKey: own.find((c) => c.kind === "p")?.columns ?? [],
              foreignKeys: own
                .filter((c) => c.kind === "f")
                .map((c) => ({ columns: c.columns, references: { table: c.ref_table ?? "", columns: c.ref_columns } })),
              unique: own.filter((c) => c.kind === "u").map((c) => c.columns),
              checks: own.filter((c) => c.kind === "c").map((c) => c.definition),
            };
          });
        });
      } catch (error) {
        return databaseError("describe the sales database", error);
      }

      const lines = tables.map((t) => {
        const links = t.foreignKeys.map((f) => `${f.columns.join(", ")} -> ${f.references.table}`).join("; ");
        return `- ${t.name} (${t.rowsInYourCompany} rows in your company): key (${t.primaryKey.join(", ")})${links ? `; links ${links}` : ""}`;
      });
      const note =
        "Every table carries org_id, and org_id is part of every primary and foreign key, so a row can only point at rows of the same company. order_items.unit_price is a deliberate copy of the price on the day of sale.";
      return {
        content: [{ type: "text", text: `The sales database (third normal form):\n${lines.join("\n")}\n${note}` }],
        structuredContent: { tables, note },
      };
    },
  );
}
