import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { databaseError, quoted } from "./shared";

// Runs the same question twice, once the spreadsheet way against
// staging.flat_sales and once against the normalized tables, and reports
// where the answers differ and which anomaly of the flat design explains it.
//
// Each query returns rows of { key, value } as text, so the two answers can be
// compared row by row. $1 is always the caller's company.

interface Comparison {
  explanation: string;
  flat: string;
  normalized: string;
  anomalies: string;
}

const FLAT = "staging.flat_sales";
// A spreadsheet SUM can only read cells that hold one value.
const SINGLE = "product_name NOT LIKE '%;%'";

const COMPARISONS = {
  customer_cities: {
    explanation:
      "Each customer's name and city. The spreadsheet repeats them on every row, so a customer who moved, or whose name was typed two ways, has several versions; the customers table stores each fact once.",
    flat: `
      SELECT customer_email AS key,
             string_agg(DISTINCT customer_name || ' in ' || customer_city, ' / ') AS value
      FROM ${FLAT} WHERE org_id = $1
      GROUP BY customer_email ORDER BY 1`,
    normalized: `
      SELECT email AS key, name || ' in ' || city AS value
      FROM customers WHERE org_id = $1 ORDER BY 1`,
    anomalies: `
      SELECT 'update anomaly' AS kind,
             customer_email || ' appears with ' || count(DISTINCT customer_city) || ' cities (' ||
             string_agg(DISTINCT customer_city, ', ') || ') across ' || count(*) ||
             ' rows: the city is copied onto every row, and only some rows were updated when the customer moved' AS detail
      FROM ${FLAT} WHERE org_id = $1
      GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
      UNION ALL
      SELECT 'update anomaly',
             customer_email || ' appears under ' || count(DISTINCT customer_name) || ' names (' ||
             string_agg(DISTINCT customer_name, ', ') || '): the name was retyped on each row'
      FROM ${FLAT} WHERE org_id = $1
      GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1`,
  },
  revenue_by_city: {
    explanation:
      "Revenue per city. The spreadsheet total uses the city typed on each row and can't read cells holding several products; the normalized total uses each customer's one current city and every order line.",
    flat: `
      SELECT customer_city AS key, round(sum(unit_price::numeric * quantity::int), 2)::text AS value
      FROM ${FLAT} WHERE org_id = $1 AND ${SINGLE}
      GROUP BY customer_city ORDER BY 1`,
    normalized: `
      SELECT cu.city AS key, round(sum(i.quantity * i.unit_price), 2)::text AS value
      FROM order_items AS i
      JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE i.org_id = $1
      GROUP BY cu.city ORDER BY 1`,
    anomalies: `
      SELECT '1NF violation' AS kind,
             count(*) || ' spreadsheet rows hold several products in one cell, so a SUM over the sheet skips them' AS detail
      FROM ${FLAT} WHERE org_id = $1 AND NOT (${SINGLE})
      HAVING count(*) > 0
      UNION ALL
      SELECT 'update anomaly',
             customer_email || '''s revenue is split between ' || string_agg(DISTINCT customer_city, ' and ') ||
             ' in the spreadsheet, because rows typed before and after a move disagree'
      FROM ${FLAT} WHERE org_id = $1
      GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1`,
  },
  product_catalog: {
    explanation:
      "Each product's category and price. In the spreadsheet a 'product' cell may list several products, and one product shows every price it was ever sold at; the products table has one row per product with today's list price, and the price paid stays on each order line.",
    flat: `
      SELECT product_name AS key,
             string_agg(DISTINCT category, ' / ') || ' at ' || string_agg(DISTINCT unit_price, ' / ') AS value
      FROM ${FLAT} WHERE org_id = $1
      GROUP BY product_name ORDER BY 1`,
    normalized: `
      SELECT p.name AS key, c.name || ' at ' || p.list_price::text AS value
      FROM products AS p
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 ORDER BY 1`,
    anomalies: `
      SELECT '1NF violation' AS kind,
             quote_literal(product_name) || ' is several products typed into one cell' AS detail
      FROM ${FLAT} WHERE org_id = $1 AND NOT (${SINGLE})
      GROUP BY product_name
      UNION ALL
      SELECT 'price copied on purpose',
             product_name || ' was sold at ' || count(DISTINCT unit_price) || ' prices (' ||
             string_agg(DISTINCT unit_price, ', ') ||
             '): the price paid belongs to the sale, so order_items.unit_price keeps it and products.list_price holds today''s price'
      FROM ${FLAT} WHERE org_id = $1 AND ${SINGLE}
      GROUP BY product_name HAVING count(DISTINCT unit_price) > 1`,
  },
  units_by_product: {
    explanation:
      "Units sold per product. Summing the spreadsheet's quantity column misses every unit typed into a multi-product cell; order_items has one line per product per order.",
    flat: `
      SELECT product_name AS key, sum(quantity::int)::text AS value
      FROM ${FLAT} WHERE org_id = $1 AND ${SINGLE}
      GROUP BY product_name ORDER BY 1`,
    normalized: `
      SELECT p.name AS key, sum(i.quantity)::text AS value
      FROM order_items AS i
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1
      GROUP BY p.name ORDER BY 1`,
    anomalies: `
      SELECT '1NF violation' AS kind,
             count(*) || ' rows list several products and quantities in one cell (for example ' ||
             quote_literal(min(quantity)) || '), which a numeric SUM can''t read' AS detail
      FROM ${FLAT} WHERE org_id = $1 AND NOT (${SINGLE})
      HAVING count(*) > 0`,
  },
} satisfies Record<string, Comparison>;

type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

const inputSchema = z.strictObject({
  question: z
    .enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}.` })
    .describe(`Which question to run against both designs:\n${COMPARISON_NAMES.map((n) => `- ${n}: ${COMPARISONS[n].explanation}`).join("\n")}`),
});

const rowSchema = z.object({ key: z.string(), value: z.string().nullable() });
const answerSchema = z.object({ rows: z.array(rowSchema), rowCount: z.number().int() });

const outputSchema = z.object({
  question: z.enum(COMPARISON_NAMES),
  explanation: z.string(),
  flat: answerSchema.describe("The answer from the old spreadsheet, staging.flat_sales."),
  normalized: answerSchema.describe("The answer from the normalized tables."),
  differences: z.object({
    onlyInFlat: z.array(z.string()).describe("Keys the spreadsheet has and the normalized tables don't."),
    onlyInNormalized: z.array(z.string()).describe("Keys the normalized tables have and the spreadsheet doesn't."),
    changed: z.array(z.object({ key: z.string(), flat: z.string().nullable(), normalized: z.string().nullable() })),
  }),
  anomalies: z.array(z.object({ kind: z.string(), detail: z.string() })),
});

type Row = z.infer<typeof rowSchema>;

export function registerCompareDesigns(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized tables",
      description:
        "Run one question against both the original flat sales spreadsheet and the normalized tables, then list the differences and the anomaly behind each one (update, insert or delete anomalies, multi-value cells, a price copied on purpose). Use it when the user asks why the spreadsheet gave a wrong or inconsistent answer, such as a customer with two cities, or why the database is designed the way it is. For ordinary business answers use answer_business_question. It reads only.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const comparison: Comparison = COMPARISONS[question];
      let flat: Row[];
      let normalized: Row[];
      let anomalies: { kind: string; detail: string }[];
      try {
        [flat, normalized, anomalies] = await db.forTenant(ctx, async (query) => [
          await query<Row>(comparison.flat, [ctx.orgId]),
          await query<Row>(comparison.normalized, [ctx.orgId]),
          // A fixed order (the anomaly queries are UNIONs with none of their own),
          // so the same question always gives the same answer.
          await query<{ kind: string; detail: string }>(`SELECT * FROM (${comparison.anomalies}) AS a ORDER BY kind, detail`, [ctx.orgId]),
        ]);
      } catch (error) {
        return databaseError(`compare the designs for ${question}`, error);
      }

      const flatByKey = new Map(flat.map((r) => [r.key, r.value]));
      const normalizedByKey = new Map(normalized.map((r) => [r.key, r.value]));
      const differences = {
        onlyInFlat: flat.filter((r) => !normalizedByKey.has(r.key)).map((r) => r.key),
        onlyInNormalized: normalized.filter((r) => !flatByKey.has(r.key)).map((r) => r.key),
        changed: flat
          .filter((r) => normalizedByKey.has(r.key) && normalizedByKey.get(r.key) !== r.value)
          .map((r) => ({ key: r.key, flat: r.value, normalized: normalizedByKey.get(r.key) ?? null })),
      };

      const count = differences.onlyInFlat.length + differences.onlyInNormalized.length + differences.changed.length;
      const lines = [
        ...differences.changed.slice(0, 8).map((d) => `- ${quoted(d.key)}: spreadsheet ${quoted(d.flat ?? "none")}, normalized ${quoted(d.normalized ?? "none")}`),
        ...differences.onlyInFlat.slice(0, 5).map((k) => `- only in the spreadsheet: ${quoted(k)}`),
        ...differences.onlyInNormalized.slice(0, 5).map((k) => `- only in the normalized tables: ${quoted(k)}`),
      ];
      const why = anomalies.map((a) => `- ${a.kind}: ${a.detail}`);
      const text =
        flat.length === 0 && normalized.length === 0
          ? `${question}: your company has no sales data yet, so there is nothing to compare.`
          : [
              `${question}: ${comparison.explanation}`,
              count === 0 ? "Both designs give the same answer." : `${count} difference${count === 1 ? "" : "s"}:`,
              ...lines,
              ...(why.length > 0 ? ["Why:", ...why] : []),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          question,
          explanation: comparison.explanation,
          flat: { rows: flat, rowCount: flat.length },
          normalized: { rows: normalized, rowCount: normalized.length },
          differences,
          anomalies,
        },
      };
    },
  );
}
