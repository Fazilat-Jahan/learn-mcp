import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { databaseError, quoted } from "./shared";

// Ten named business questions, each a FIXED, parameterized query written and
// reviewed here. The model picks a question by name and may narrow it with a
// date range and a limit; it can never send SQL. That keeps every query
// readable in code review, scoped to the caller's company, and cheap to run.
//
// Every query receives $1 = the caller's company (from the verified token),
// $2 = from date, $3 = to date (either may be NULL for "no bound"), and the
// limited ones $4 = the most rows to return.

// The order lines in the requested period, for the caller's company only.
// Exported: get_sales_summary builds its totals on the same lines.
export const LINES = `
  WITH lines AS (
    SELECT o.order_id, o.order_ref, o.ordered_on, o.customer_id,
           i.product_id, i.quantity, i.unit_price, i.quantity * i.unit_price AS amount
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.ordered_on >= $2::date)
      AND ($3::date IS NULL OR o.ordered_on <= $3::date)
  )`;

interface Question {
  description: string;
  // Whether the query takes $4, the row limit.
  limited: boolean;
  sql: string;
}

const QUESTIONS = {
  monthly_revenue: {
    description: "Revenue and number of orders for each month, oldest first.",
    limited: false,
    sql: `${LINES}
      SELECT to_char(date_trunc('month', ordered_on), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             round(sum(amount), 2)::float8 AS revenue
      FROM lines
      GROUP BY 1
      ORDER BY 1`,
  },
  top_products: {
    description: "The products that brought in the most revenue, with units sold.",
    limited: true,
    sql: `${LINES}
      SELECT p.name AS product, c.name AS category,
             sum(l.quantity)::int AS units, round(sum(l.amount), 2)::float8 AS revenue
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },
  top_customers: {
    description: "The customers who spent the most, with their number of orders.",
    limited: true,
    sql: `${LINES}
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT l.order_id)::int AS orders, round(sum(l.amount), 2)::float8 AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },
  revenue_by_category: {
    description: "Revenue and units for each product category, with each category's share of the total.",
    limited: false,
    sql: `${LINES}
      SELECT c.name AS category, sum(l.quantity)::int AS units,
             round(sum(l.amount), 2)::float8 AS revenue,
             round(100 * sum(l.amount) / sum(sum(l.amount)) OVER (), 1)::float8 AS share_pct
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category`,
  },
  revenue_by_city: {
    description: "Revenue for each city, by the customer's CURRENT city, with how many customers and orders.",
    limited: false,
    sql: `${LINES}
      SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int AS orders, round(sum(l.amount), 2)::float8 AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.city
      ORDER BY revenue DESC, cu.city`,
  },
  average_order_value: {
    description: "Number of orders, total revenue, the average order value and the largest order (one row).",
    limited: false,
    sql: `${LINES},
      totals AS (SELECT order_id, sum(amount) AS total FROM lines GROUP BY order_id)
      SELECT count(*)::int AS orders,
             coalesce(round(sum(total), 2), 0)::float8 AS revenue,
             coalesce(round(avg(total), 2), 0)::float8 AS average_order_value,
             coalesce(max(total), 0)::float8 AS largest_order
      FROM totals`,
  },
  repeat_customers: {
    description: "Customers who ordered at least twice, most orders first, with first and last order dates.",
    limited: true,
    sql: `${LINES}
      SELECT cu.name AS customer, cu.city, count(DISTINCT l.order_id)::int AS orders,
             to_char(min(l.ordered_on), 'YYYY-MM-DD') AS first_order,
             to_char(max(l.ordered_on), 'YYYY-MM-DD') AS last_order,
             round(sum(l.amount), 2)::float8 AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING count(DISTINCT l.order_id) >= 2
      ORDER BY orders DESC, customer
      LIMIT $4`,
  },
  inactive_customers: {
    description:
      "Customers with NO order in the period (default: the 90 days up to today), with their last order ever. Use it to find customers to win back.",
    limited: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             to_char(max(o.ordered_on), 'YYYY-MM-DD') AS last_order,
             count(o.order_id)::int AS orders_ever
      FROM customers AS cu
      LEFT JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM orders AS recent
          WHERE recent.org_id = cu.org_id AND recent.customer_id = cu.customer_id
            AND recent.ordered_on BETWEEN $2::date AND $3::date
        )
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY last_order NULLS FIRST, customer
      LIMIT $4`,
  },
  price_changes: {
    description:
      "Products sold at more than one price in the period, with the lowest and highest price charged and today's list price.",
    limited: true,
    sql: `${LINES}
      SELECT p.name AS product,
             min(l.unit_price)::float8 AS lowest_price, max(l.unit_price)::float8 AS highest_price,
             p.list_price::float8 AS current_list_price, count(DISTINCT l.unit_price)::int AS prices_charged
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT l.unit_price) > 1
      ORDER BY product
      LIMIT $4`,
  },
  largest_orders: {
    description: "The biggest orders by value, with date, customer, number of lines and units.",
    limited: true,
    sql: `${LINES}
      SELECT l.order_ref, to_char(l.ordered_on, 'YYYY-MM-DD') AS ordered_on, cu.name AS customer,
             count(*)::int AS lines, sum(l.quantity)::int AS units, round(sum(l.amount), 2)::float8 AS total
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY l.order_id, l.order_ref, l.ordered_on, cu.name
      ORDER BY total DESC, l.order_ref
      LIMIT $4`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

const dateField = (which: string) =>
  z.iso
    .date({ error: `${which} must be a date like 2026-11-01.` })
    .optional()
    .describe(`${which === "from" ? "First" : "Last"} day to include, as YYYY-MM-DD. Leave it out for no ${which === "from" ? "start" : "end"} limit.`);

// strictObject: an argument the schema doesn't name (such as "sql") is
// rejected, not silently dropped, so the model learns at once that it can't
// send a query of its own.
const inputSchema = z.strictObject({
  question: z
    .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
    .describe(
      `Which question to answer:\n${QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].description}`).join("\n")}`,
    ),
  from: dateField("from"),
  to: dateField("to"),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 25." })
    .int("limit must be a whole number from 1 to 25.")
    .min(1, "limit must be a whole number from 1 to 25.")
    .max(25, "limit must be a whole number from 1 to 25.")
    .default(10)
    .describe("For ranked questions (top_*, repeat_*, inactive_*, price_changes, largest_orders): the most rows to return. Default 10."),
});

const cellSchema = z.union([z.string(), z.number(), z.null()]);

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  description: z.string(),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), cellSchema)),
  rowCount: z.number().int(),
});

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

export function registerAnswerBusinessQuestion(server: McpServer, db: Database, ctx: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions about your company's sales, as text with no screen: revenue by month, top products, top customers, revenue by category or city, average order value, repeat and inactive customers, price changes, largest orders, optionally for a date range. Use it for the questions the other sales tools don't cover (category, city, average order value, repeat or inactive customers, price changes, largest orders), choosing the closest question; combine several calls for a broader answer. For revenue by month, top products or top customers, use get_sales_summary when the user wants a chart, and this tool when text is enough (for example beside a chart already shown); to see orders use list_orders, which shows a table. It reads only, and it can't run arbitrary SQL. Dates are order dates; amounts are in your company's currency: get_company_settings says which one, so don't assume a currency.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return {
          isError: true,
          content: [{ type: "text", text: `from (${from}) is after to (${to}). Swap them or widen the range.` }],
        };
      }

      const chosen: Question = QUESTIONS[question];
      // inactive_customers needs a closed period: by default the 90 days up to today.
      let periodFrom = from ?? null;
      let periodTo = to ?? null;
      if (question === "inactive_customers") {
        periodTo ??= isoDay(new Date());
        periodFrom ??= isoDay(new Date(Date.parse(periodTo) - 90 * DAY_MS));
      }
      const params = chosen.limited ? [ctx.orgId, periodFrom, periodTo, limit] : [ctx.orgId, periodFrom, periodTo];

      let rows: Record<string, string | number | null>[];
      try {
        rows = await db.forTenant(ctx, (query) => query<Record<string, string | number | null>>(chosen.sql, params));
      } catch (error) {
        return databaseError(`answer ${question}`, error);
      }

      const columns = rows[0] === undefined ? [] : Object.keys(rows[0]);
      const range = periodFrom === null && periodTo === null ? "all dates" : `${periodFrom ?? "the start"} to ${periodTo ?? "the latest order"}`;
      const shown = rows.slice(0, 12).map((row) => `- ${columns.map((c) => `${c}: ${format(row[c])}`).join(", ")}`);
      const more = rows.length > shown.length ? `\n(${rows.length - shown.length} more rows in the structured result.)` : "";
      const text =
        rows.length === 0
          ? `${question} (${range}): no matching sales for your company.`
          : `${question} (${range}): ${chosen.description}\n${shown.join("\n")}${more}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          question,
          description: chosen.description,
          period: { from: periodFrom, to: periodTo },
          columns,
          rows,
          rowCount: rows.length,
        },
      };
    },
  );
}

// Text from the database is quoted as data; numbers and dates print as they are.
function format(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "number") return String(value);
  return /^\d{4}-\d{2}(-\d{2})?$/.test(value) || /^SO-\d+$/.test(value) ? value : quoted(value);
}
