// The orders table's logic, kept apart from React so the tests can check it.
import type { ListOrdersOutput, OrderRow } from "../../src/schemas/sales";

// The most rows the table keeps after "Load more". Past this the widget asks
// the user to narrow the filters in the chat instead: a chat widget is for a
// quick look, and the totals line already counts every matching order.
export const MAX_TABLE_ROWS = 200;
export const PAGE_SIZE = 20;

// The arguments for the next page: the SAME filters as the page on screen
// (a cursor means "after this order" in THAT filtered list; with other
// filters it would page a different list), plus the cursor. Never a company
// ID: the server takes the company from the signed-in user's token.
export function nextPageArgs(result: Pick<ListOrdersOutput, "filters">, cursor: string): Record<string, unknown> {
  const args: Record<string, unknown> = { cursor, limit: PAGE_SIZE };
  for (const [key, value] of Object.entries(result.filters)) {
    if (value !== null) args[key] = value;
  }
  return args;
}

export type SortKey = "ordered_on" | "order_ref" | "customer" | "lines" | "units" | "total";
export type SortDirection = "ascending" | "descending";

// Sorts the rows already on screen (a copy; the input is left alone). Ties
// keep the server's order, newest first, because Array.prototype.sort is stable.
export function sortOrders(rows: readonly OrderRow[], key: SortKey, direction: SortDirection): OrderRow[] {
  const sign = direction === "ascending" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return sign * order;
  });
}

// "3 orders match (customer contains "Al-Madina")": the filters in words, for
// the caption, so the user can see what the table is showing.
export function describeFilters(filters: ListOrdersOutput["filters"]): string {
  const parts: string[] = [];
  if (filters.from !== null || filters.to !== null) parts.push(`${filters.from ?? "the start"} to ${filters.to ?? "today"}`);
  if (filters.customer !== null) parts.push(`customer contains “${filters.customer}”`);
  if (filters.product !== null) parts.push(`product contains “${filters.product}”`);
  return parts.length === 0 ? "all dates" : parts.join(", ");
}
