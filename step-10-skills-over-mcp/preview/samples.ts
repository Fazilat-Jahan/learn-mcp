// Sample tool results for the preview host. Every one is parsed with the
// server's own schema (src/schemas/sales.ts) when the page loads, so the
// samples can't drift from what the tools really return.
import {
  createOrderOutput,
  type CreateOrderOutput,
  type GroupBy,
  listOrdersOutput,
  type ListOrdersOutput,
  type OrderRow,
  orderFormOutput,
  type OrderFormOutput,
  salesSummaryOutput,
  type SalesSummaryOutput,
} from "../src/schemas/sales";

// One customer's name is page code, as an attacker could store it: the
// widgets must show it as text (book lesson 20.7). Look for it in the table.
const CUSTOMERS = [
  { name: "Al-Madina Mart", email: "orders@almadina-mart.example", city: "Lahore" },
  { name: "Crescent Wholesale & Sons, Gulberg Branch (Head Office)", email: "buying@crescent.example", city: "Lahore" },
  { name: "Karachi Kirana", email: "kk@kirana.example", city: "Karachi" },
  { name: '<img src=x onerror="alert(1)">', email: "attacker@example.com", city: "Multan" },
];
const PRODUCTS = [
  { name: "Basmati Rice 5kg", list_price: 1850 },
  { name: "Chana Daal 1kg", list_price: 420.5 },
  { name: "Cooking Oil 3L", list_price: 1675 },
  { name: "Sugar 1kg", list_price: 165 },
];

// 45 orders, newest first, so Load more has two more pages.
const ALL_ORDERS: OrderRow[] = Array.from({ length: 45 }, (_, i) => {
  const customer = CUSTOMERS[i % CUSTOMERS.length]!;
  const day = new Date(Date.UTC(2026, 10, 30) - i * 86_400_000 * 2).toISOString().slice(0, 10);
  const units = 3 + ((i * 7) % 20);
  return { order_ref: `SO-${11000 - i}`, ordered_on: day, customer: customer.name, city: customer.city, lines: 1 + (i % 3), units, total: units * 410.25 };
});

export function ordersPage(cursor: string | undefined, limit = 20): ListOrdersOutput {
  const start = cursor === undefined ? 0 : Number(cursor);
  const orders = ALL_ORDERS.slice(start, start + limit);
  const next = start + limit < ALL_ORDERS.length ? String(start + limit) : null;
  return listOrdersOutput.parse({
    orders,
    nextCursor: next,
    matching: {
      orders: ALL_ORDERS.length,
      revenue: Math.round(ALL_ORDERS.reduce((s, o) => s + o.total, 0) * 100) / 100,
      first_order: ALL_ORDERS.at(-1)!.ordered_on,
      last_order: ALL_ORDERS[0]!.ordered_on,
    },
    filters: { from: null, to: null, customer: null, product: null },
  });
}

export const emptyOrders: ListOrdersOutput = listOrdersOutput.parse({
  orders: [],
  nextCursor: null,
  matching: { orders: 0, revenue: 0, first_order: null, last_order: null },
  filters: { from: null, to: null, customer: "zzzz", product: null },
});

export function salesSummary(groupBy: GroupBy): SalesSummaryOutput {
  const groups =
    groupBy === "month"
      ? Array.from({ length: 12 }, (_, i) => {
          const revenue = 250_000 + ((i * 53_000) % 180_000) + i * 9_000;
          return { key: `2026-${String(i + 1).padStart(2, "0")}`, orders: 25 + i, units: 300 + i * 11, revenue, share_pct: 0 };
        })
      : (groupBy === "product" ? PRODUCTS.map((p) => p.name) : CUSTOMERS.map((c) => c.name)).map((key, i) => ({
          key,
          orders: 90 - i * 15,
          units: 1200 - i * 200,
          revenue: 1_600_000 / (i + 1),
          share_pct: 0,
        }));
  const total = groups.reduce((s, g) => s + g.revenue, 0);
  for (const g of groups) g.share_pct = Math.round((1000 * g.revenue) / total) / 10;
  return salesSummaryOutput.parse({
    group_by: groupBy,
    period: { from: "2026-01-01", to: "2026-12-31" },
    groups,
    totalGroups: groups.length + (groupBy === "month" ? 0 : 3),
    totals: { orders: groups.reduce((s, g) => s + g.orders, 0), units: groups.reduce((s, g) => s + g.units, 0), revenue: total },
  });
}

export const emptySummary: SalesSummaryOutput = salesSummaryOutput.parse({
  group_by: "month",
  period: { from: "2030-01-01", to: "2030-12-31" },
  groups: [],
  totalGroups: 0,
  totals: { orders: 0, units: 0, revenue: 0 },
});

export const orderForm: OrderFormOutput = orderFormOutput.parse({
  customers: CUSTOMERS,
  products: PRODUCTS,
  truncated: false,
  today: new Date().toISOString().slice(0, 10),
  maxLines: 20,
  prefill: { customer_email: "orders@almadina-mart.example", lines: [{ product: "basmati rice 5kg", quantity: 3 }, { product: "Gold bars", quantity: 1 }] },
});

export const emptyForm: OrderFormOutput = orderFormOutput.parse({ ...orderForm, customers: [], prefill: {} });

export function createdOrder(args: { customer_email: string; lines: { product: string; quantity: number }[]; ordered_on?: string }): CreateOrderOutput {
  const customer = CUSTOMERS.find((c) => c.email === args.customer_email)!;
  const lines = args.lines.map((l) => {
    const unit = PRODUCTS.find((p) => p.name === l.product)?.list_price ?? 0;
    return { product: l.product, quantity: l.quantity, unit_price: unit, amount: Math.round(unit * l.quantity * 100) / 100 };
  });
  return createOrderOutput.parse({
    order_ref: "SO-11001",
    ordered_on: args.ordered_on ?? new Date().toISOString().slice(0, 10),
    customer: customer.name,
    lines,
    total: Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100,
  });
}
