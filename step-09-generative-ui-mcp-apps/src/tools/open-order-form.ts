import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Database, TenantContext } from "../db/client";
import { MAX_FORM_CHOICES, MAX_ORDER_LINES, type FormCustomer, type FormProduct, openOrderFormInput, orderFormOutput } from "../schemas/sales";
import { widgetFor } from "../widgets";
import { databaseError, quoted } from "./shared";

// Opens the OrderForm widget (step 9). This tool only READS: it sends the form
// the company's customers and products (with today's list prices) so the user
// can pick them instead of typing names. The order itself is created later by
// create_order, which the form calls through the host when the user presses
// "Create order", after a review step. create_order checks everything again,
// so nothing the form shows or sends is trusted on its own.
//
// Both lists come from the caller's company only: forTenant sets the company
// for row-level security, and each query filters by org_id as well.

const CUSTOMERS_SQL = `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2`;
const PRODUCTS_SQL = `SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`;

// How many names the text answer lists, for hosts that don't show the form.
const TEXT_SAMPLE = 25;

const today = () => new Date().toISOString().slice(0, 10);

export function registerOpenOrderForm(server: McpServer, db: Database, ctx: TenantContext): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description: "Open an order form in the chat, where the user picks one of your company's customers and products from lists, sets quantities, checks the order and creates it with one button (the form calls create_order). Use it when the user wants to enter, place or create a new order, such as 'I need to enter an order', 'new order for Al-Madina Mart' or 'give me an order form'. Pass anything the user already said (customer email, products, quantities, date) to fill the form in; the user can change it. It reads only: nothing is saved until the user presses Create order in the form, so after calling it don't call create_order for the same order.",
      inputSchema: openOrderFormInput,
      outputSchema: orderFormOutput,
      // It only reads the customer and product lists; the form's own button
      // calls create_order, which is the write.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetFor("order-form"),
    },
    async (prefill) => {
      let customers: FormCustomer[];
      let products: FormProduct[];
      try {
        // One more than the limit, to know whether the list was cut.
        [customers, products] = await db.forTenant(ctx, async (query) => [
          await query<FormCustomer>(CUSTOMERS_SQL, [ctx.orgId, MAX_FORM_CHOICES + 1]),
          await query<FormProduct>(PRODUCTS_SQL, [ctx.orgId, MAX_FORM_CHOICES + 1]),
        ]);
      } catch (error) {
        return databaseError("open the order form", error);
      }
      const truncated = customers.length > MAX_FORM_CHOICES || products.length > MAX_FORM_CHOICES;
      customers = customers.slice(0, MAX_FORM_CHOICES);
      products = products.slice(0, MAX_FORM_CHOICES);

      const sample = <T,>(items: T[], show: (item: T) => string) =>
        items.slice(0, TEXT_SAMPLE).map(show).join(", ") + (items.length > TEXT_SAMPLE ? `, and ${items.length - TEXT_SAMPLE} more` : "");
      const text =
        customers.length === 0 || products.length === 0
          ? `Your company has ${customers.length} customers and ${products.length} products, so an order can't be entered yet: it needs at least one of each.`
          : [
              `Opened the order form: ${customers.length} customers and ${products.length} products to choose from. The user fills it in, reviews it and presses Create order; the form then calls create_order once. Don't call create_order yourself for this order unless the user asks you to.`,
              `If no form is shown, ask the user for the customer, the products and the quantities, confirm them, then call create_order.`,
              `Customers: ${sample(customers, (c) => `${quoted(c.name)} (${quoted(c.email)})`)}.`,
              `Products: ${sample(products, (p) => `${quoted(p.name)} at ${p.list_price}`)}.`,
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { customers, products, truncated, today: today(), maxLines: MAX_ORDER_LINES, prefill },
      };
    },
  );
}
