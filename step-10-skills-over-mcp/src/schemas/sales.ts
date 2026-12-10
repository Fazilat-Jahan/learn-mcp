// The schemas of the sales tools that have a screen (step 9), shared by the
// server and the widgets. One Zod schema per input and per structured result:
// the tool registers it (so the SDK checks the result and lists the JSON
// Schema), and the widget parses the same structuredContent with it before
// drawing anything. If the server's result shape changes, the widget's
// typecheck breaks at build time instead of the screen breaking in a chat.
//
// This file imports nothing but Zod, because the widget build bundles it into
// browser code: never import the database, auth or Worker modules here.
import { z } from "zod";

// ---------------------------------------------------------------- list_orders

export const MAX_ORDERS_PAGE = 50;

const dateField = (which: "from" | "to") =>
  z.iso
    .date({ error: `${which} must be a date like 2026-11-01.` })
    .optional()
    .describe(`${which === "from" ? "First" : "Last"} order date to include, as YYYY-MM-DD. Leave it out for no limit.`);

const pageLimit = `limit must be a whole number from 1 to ${MAX_ORDERS_PAGE}.`;

export const listOrdersInput = z.strictObject({
  from: dateField("from"),
  to: dateField("to"),
  customer: z
    .string()
    .trim()
    .min(2, "customer must be at least 2 characters.")
    .max(100, "customer must be at most 100 characters.")
    .optional()
    .describe("Only orders from customers whose name or email contains this text (case-insensitive), e.g. 'Al-Madina'."),
  product: z
    .string()
    .trim()
    .min(2, "product must be at least 2 characters.")
    .max(100, "product must be at most 100 characters.")
    .optional()
    .describe("Only orders with at least one line for a product whose name contains this text, e.g. 'Basmati'."),
  limit: z
    .number({ error: pageLimit })
    .int(pageLimit)
    .min(1, pageLimit)
    .max(MAX_ORDERS_PAGE, pageLimit)
    .default(20)
    .describe(`Orders per page, 1 to ${MAX_ORDERS_PAGE}. Default 20.`),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("To get the next page, pass nextCursor from the previous call with the SAME filters. Leave it out for the first page."),
});

export const orderRow = z.object({
  order_ref: z.string(),
  ordered_on: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.number(),
});

export const listOrdersOutput = z.object({
  orders: z.array(orderRow),
  nextCursor: z.string().nullable().describe("Pass this as cursor for the next page; null on the last page."),
  matching: z.object({
    orders: z.number().int().describe("How many orders match the filters in total, across all pages."),
    revenue: z.number(),
    first_order: z.string().nullable(),
    last_order: z.string().nullable(),
  }),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer: z.string().nullable(),
    product: z.string().nullable(),
  }),
});

export type OrderRow = z.infer<typeof orderRow>;
export type ListOrdersOutput = z.infer<typeof listOrdersOutput>;

// ---------------------------------------------------------- get_sales_summary

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

const groupLimit = "limit must be a whole number from 1 to 36.";

export const salesSummaryInput = z.strictObject({
  group_by: z
    .enum(GROUP_BY, { error: "group_by must be month, product or customer." })
    .describe("month: revenue per calendar month (a trend); product: best-selling products; customer: biggest customers."),
  from: dateField("from"),
  to: dateField("to"),
  limit: z
    .number({ error: groupLimit })
    .int(groupLimit)
    .min(1, groupLimit)
    .max(36, groupLimit)
    .default(12)
    .describe("The most groups to return: the latest months, or the top products or customers by revenue. Default 12."),
});

export const salesGroup = z.object({
  key: z.string().describe("The month (YYYY-MM), product name or customer name."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
  share_pct: z.number().describe("This group's share of total revenue, in percent."),
});

export const salesTotals = z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() });

export const salesSummaryOutput = z.object({
  group_by: z.enum(GROUP_BY),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  groups: z.array(salesGroup),
  totalGroups: z.number().int().describe("How many groups exist; more than groups.length means the rest were left out."),
  totals: salesTotals,
});

export type SalesGroup = z.infer<typeof salesGroup>;
export type SalesTotals = z.infer<typeof salesTotals>;
export type SalesSummaryOutput = z.infer<typeof salesSummaryOutput>;

// --------------------------------------------------------------- create_order

export const MAX_ORDER_LINES = 20;
const quantityRule = "quantity must be a whole number from 1 to 10000.";

export const orderLineInput = z.strictObject({
  product: z
    .string()
    .trim()
    .min(1, "Each line needs a product name.")
    .max(200, "A product name is at most 200 characters.")
    .describe("The product's exact name, as list_orders, get_sales_summary or open_order_form show it (case doesn't matter)."),
  quantity: z.number({ error: quantityRule }).int(quantityRule).min(1, quantityRule).max(10_000, quantityRule),
});

export const createOrderInput = z.strictObject({
  customer_email: z
    .email({ error: "customer_email must be the customer's email address, like orders@almadina-mart.example." })
    .max(200)
    .describe("The email of an EXISTING customer of your company. This tool doesn't create customers."),
  ordered_on: z.iso
    .date({ error: "ordered_on must be a date like 2026-12-07." })
    .optional()
    .describe("The order date, YYYY-MM-DD. Leave it out for today. It can't be in the future."),
  lines: z
    .array(orderLineInput)
    .min(1, "An order needs at least one line.")
    .max(MAX_ORDER_LINES, `An order has at most ${MAX_ORDER_LINES} lines.`)
    .refine((lines) => new Set(lines.map((l) => l.product.toLowerCase())).size === lines.length, {
      error: "List each product once; put the total quantity on that one line.",
    })
    .describe(`The products and quantities, 1 to ${MAX_ORDER_LINES} lines, each product once. Prices are taken from the product list.`),
});

export const createOrderOutput = z.object({
  order_ref: z.string(),
  ordered_on: z.string(),
  customer: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.number(), amount: z.number() })),
  total: z.number(),
});

export type CreateOrderInput = z.input<typeof createOrderInput>;
export type CreateOrderOutput = z.infer<typeof createOrderOutput>;

// ------------------------------------------------------------ open_order_form

// The most customers and products the form offers. The demo company has 12
// and 10; a real distributor might have a few hundred. Past this the form
// says so, and the user can still ask the model to call create_order.
export const MAX_FORM_CHOICES = 500;

// What the model already knows, to start the form with. Everything is
// optional and only a suggestion: the user sees it and can change it, and the
// server checks the final order again in create_order.
export const openOrderFormInput = z.strictObject({
  customer_email: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("The customer's email, if the user named the customer. Leave it out if not known."),
  ordered_on: z.iso.date({ error: "ordered_on must be a date like 2026-12-07." }).optional().describe("The order date, if the user gave one."),
  lines: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(200),
        quantity: z.number().int().min(1).max(10_000),
      }),
    )
    .max(MAX_ORDER_LINES)
    .optional()
    .describe("Products and quantities the user already mentioned, to fill the form's lines."),
});

export const formCustomer = z.object({ name: z.string(), email: z.string(), city: z.string() });
export const formProduct = z.object({ name: z.string(), list_price: z.number() });

export const orderFormOutput = z.object({
  customers: z.array(formCustomer),
  products: z.array(formProduct),
  truncated: z.boolean().describe("True if the company has more customers or products than the form lists."),
  today: z.string().describe("Today's date (UTC), the latest date an order can have."),
  maxLines: z.number().int(),
  prefill: openOrderFormInput,
});

export type FormCustomer = z.infer<typeof formCustomer>;
export type FormProduct = z.infer<typeof formProduct>;
export type OrderFormOutput = z.infer<typeof orderFormOutput>;
