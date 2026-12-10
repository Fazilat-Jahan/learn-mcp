// The OrdersTable widget, shown with list_orders results. It draws the page
// the model fetched, lets the user sort it, and loads the next page by
// calling list_orders back through the host with the cursor.
//
// Every value from the database (a customer's name, a city) is rendered as
// React text, which escapes it: a name like <img onerror=...> shows as those
// characters and never runs. No widget hands React raw HTML (the build checks).
import { useEffect, useMemo, useState } from "react";
import { listOrdersOutput, type ListOrdersOutput, type OrderRow } from "../../src/schemas/sales";
import { formatAmount, formatCount } from "../shared/format";
import { ErrorNote, Waiting } from "../shared/Status";
import { useToolResult } from "../shared/useToolResult";
import { describeFilters, MAX_TABLE_ROWS, nextPageArgs, type SortDirection, type SortKey, sortOrders } from "./orders";

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: "order_ref", label: "Order" },
  { key: "ordered_on", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "lines", label: "Lines", numeric: true },
  { key: "units", label: "Units", numeric: true },
  { key: "total", label: "Total", numeric: true },
];

export function OrdersTable() {
  const { state, callTool, connectError } = useToolResult("Stockroom orders table", listOrdersOutput);

  // The first page comes from the model's tool call; "Load more" appends.
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection } | null>(null);

  // A new tool result (the model called list_orders again) replaces the table.
  useEffect(() => {
    if (state.status !== "ready") return;
    setRows(state.data.orders);
    setNextCursor(state.data.nextCursor);
    setLoadError(null);
    setSort(null);
  }, [state]);

  const shown = useMemo(() => (sort === null ? rows : sortOrders(rows, sort.key, sort.direction)), [rows, sort]);

  if (connectError !== null) return <ErrorNote message={connectError} />;
  if (state.status === "waiting") return <Waiting what="orders" />;
  if (state.status === "error") return <ErrorNote message={state.message} />;

  const result: ListOrdersOutput = state.data;
  const full = rows.length >= MAX_TABLE_ROWS;

  async function loadMore() {
    if (nextCursor === null || loading) return;
    setLoading(true);
    setLoadError(null);
    const outcome = await callTool("list_orders", nextPageArgs(result, nextCursor), listOrdersOutput);
    setLoading(false);
    if (!outcome.ok) {
      setLoadError(outcome.message);
      return;
    }
    setRows((current) => [...current, ...outcome.data.orders]);
    setNextCursor(outcome.data.nextCursor);
  }

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current?.key === key
        ? { key, direction: current.direction === "ascending" ? "descending" : "ascending" }
        : { key, direction: key === "ordered_on" || key === "total" ? "descending" : "ascending" },
    );
  }

  return (
    <main className="widget">
      <h1>Orders</h1>
      <p className="sub">
        {result.matching.orders === 0
          ? `No orders match (${describeFilters(result.filters)}).`
          : `${formatCount(result.matching.orders)} orders match (${describeFilters(result.filters)}), revenue ${formatAmount(result.matching.revenue)}. Showing ${formatCount(rows.length)}.`}
      </p>

      {rows.length > 0 && (
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Orders, {sort === null ? "newest first" : `sorted by ${sort.key} ${sort.direction}`}</caption>
            <thead>
              <tr>
                {COLUMNS.map((column) => (
                  <th
                    key={column.key}
                    scope="col"
                    className={column.numeric ? "num" : undefined}
                    aria-sort={sort?.key === column.key ? sort.direction : "none"}
                  >
                    <button type="button" className="sort" onClick={() => toggleSort(column.key)}>
                      {column.label}
                      <span aria-hidden="true">{sort?.key === column.key ? (sort.direction === "ascending" ? " ▲" : " ▼") : ""}</span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((order) => (
                <tr key={order.order_ref}>
                  <td className="ref">{order.order_ref}</td>
                  <td className="date">{order.ordered_on}</td>
                  <td>
                    {order.customer}
                    <span className="city">{order.city}</span>
                  </td>
                  <td className="num">{formatCount(order.lines)}</td>
                  <td className="num">{formatCount(order.units)}</td>
                  <td className="num">{formatAmount(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loadError !== null && <ErrorNote message={loadError} />}
      <div className="actions">
        {nextCursor !== null && !full && (
          <button type="button" onClick={loadMore} disabled={loading} aria-busy={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        {nextCursor !== null && full && (
          <p className="status">That's {MAX_TABLE_ROWS} orders. To see others, ask in the chat with narrower dates, a customer or a product.</p>
        )}
        {nextCursor === null && rows.length > 0 && <p className="status">That's every matching order.</p>}
      </div>
    </main>
  );
}
