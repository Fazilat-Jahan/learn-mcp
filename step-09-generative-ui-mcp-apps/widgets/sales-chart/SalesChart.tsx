// The SalesChart widget, shown with get_sales_summary results: revenue by
// month as columns (a trend), or by product or customer as ranked bars. The
// Month / Product / Customer buttons call get_sales_summary back through the
// host for the same period, and tell the model what the user is now looking
// at (updateModelContext), so a follow-up question refers to the right chart.
//
// One series, one hue, no legend; hover or keyboard focus shows each value,
// and "Show the numbers" has every value as a table.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { GROUP_BY, type GroupBy, type SalesGroup, salesSummaryOutput, type SalesSummaryOutput } from "../../src/schemas/sales";
import { formatAmount, formatCompact, formatCount, formatGroupKey, niceScale } from "../shared/format";
import { ErrorNote, Waiting } from "../shared/Status";
import { useToolResult } from "../shared/useToolResult";
import { columnPath, GROUP_LABELS, labelEvery, regroupArgs, showLabel } from "./chart";

interface Tip {
  group: SalesGroup;
  x: number; // px from the left of the chart box
  y: number; // px from the top of the chart box
}

export function SalesChart() {
  const { app, state, callTool, connectError } = useToolResult("Stockroom sales chart", salesSummaryOutput);
  const [result, setResult] = useState<SalesSummaryOutput | null>(null);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const latestRequest = useRef(0);

  // A new tool result from the model replaces whatever the user switched to,
  // and cancels a regroup still on its way (its answer would be stale).
  useEffect(() => {
    if (state.status === "ready") {
      latestRequest.current++;
      setLoading(null);
      setResult(state.data);
      setLoadError(null);
    }
  }, [state]);

  if (connectError !== null) return <ErrorNote message={connectError} />;
  if (state.status === "waiting") return <Waiting what="the sales summary" />;
  if (state.status === "error") return <ErrorNote message={state.message} />;
  if (result === null) return <Waiting what="the sales summary" />;
  const shown = result;

  async function regroup(groupBy: GroupBy) {
    if (groupBy === shown.group_by || loading !== null) return;
    const request = ++latestRequest.current;
    setLoading(groupBy);
    setLoadError(null);
    const outcome = await callTool("get_sales_summary", regroupArgs(shown, groupBy), salesSummaryOutput);
    if (request !== latestRequest.current) return; // a newer click won
    setLoading(null);
    if (!outcome.ok) {
      setLoadError(outcome.message);
      return;
    }
    setResult(outcome.data);
    // Quietly tell the model what is on screen now (no chat message). Hosts
    // that don't support it just say no; the chart works either way.
    app?.updateModelContext({ content: [{ type: "text", text: `The user switched the sales chart to sales by ${groupBy}. It now shows:\n${outcome.text}` }] }).catch(() => {});
  }

  const period = shown.period.from || shown.period.to ? `${shown.period.from ?? "the start"} to ${shown.period.to ?? "today"}` : "all dates";

  return (
    <main className="widget">
      <h1>Sales by {shown.group_by}</h1>
      <p className="sub">
        {period}: {formatCount(shown.totals.orders)} orders, {formatCount(shown.totals.units)} units, revenue {formatAmount(shown.totals.revenue)}
      </p>

      <div className="segmented" role="group" aria-label="Group sales by">
        {GROUP_BY.map((g) => (
          <button key={g} type="button" aria-pressed={g === shown.group_by} disabled={loading !== null} onClick={() => regroup(g)}>
            {loading === g ? "Loading…" : GROUP_LABELS[g]}
          </button>
        ))}
      </div>
      {loadError !== null && <ErrorNote message={loadError} />}

      {shown.groups.length === 0 ? (
        <p className="status">No sales in this period.</p>
      ) : shown.group_by === "month" ? (
        <ColumnChart groups={shown.groups} />
      ) : (
        <BarList groups={shown.groups} />
      )}

      {shown.totalGroups > shown.groups.length && (
        <p className="status">
          Showing {shown.groups.length} of {shown.totalGroups} {shown.group_by}s{shown.group_by === "month" ? " (the latest)" : " (the top by revenue)"}. Ask in the chat to see more.
        </p>
      )}

      {shown.groups.length > 0 && <NumbersTable result={shown} />}
    </main>
  );
}

const HEIGHT = 220;
const MARGIN = { top: 20, right: 8, bottom: 24, left: 44 };

// Revenue per month as columns from one baseline, with a recessive grid.
function ColumnChart({ groups }: { groups: SalesGroup[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [tip, setTip] = useState<Tip | null>(null);

  // Follow the widget's width, so labels stay the same size at any width.
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const plotWidth = width - MARGIN.left - MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const baseline = MARGIN.top + plotHeight;
  const { top, ticks } = niceScale(Math.max(...groups.map((g) => g.revenue)));
  const y = (value: number) => baseline - (value / top) * plotHeight;
  const slot = plotWidth / groups.length;
  const barWidth = Math.min(24, slot * 0.7);
  const every = labelEvery(groups.length, slot);
  // Direct labels on two columns only: the largest and the latest.
  const largest = groups.reduce((best, g, i) => (g.revenue > (groups[best]?.revenue ?? -1) ? i : best), 0);
  const labelled = new Set([largest, groups.length - 1]);

  return (
    <div className="chart" ref={box} onMouseLeave={() => setTip(null)}>
      <svg width={width} height={HEIGHT} role="img" aria-label={`Revenue by month, ${groups.length} months. The table below lists every value.`}>
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={MARGIN.left} x2={width - MARGIN.right} y1={y(t)} y2={y(t)} />
            <text className="tick" x={MARGIN.left - 6} y={y(t)} dy="0.32em" textAnchor="end">
              {formatCompact(t)}
            </text>
          </g>
        ))}
        {groups.map((g, i) => {
          const x = MARGIN.left + i * slot + (slot - barWidth) / 2;
          const show = () => setTip({ group: g, x: MARGIN.left + i * slot + slot / 2, y: y(g.revenue) });
          return (
            <g key={g.key}>
              <path className="bar" d={columnPath(x, barWidth, y(g.revenue), baseline)} />
              {labelled.has(i) && (
                <text className="value" x={x + barWidth / 2} y={y(g.revenue) - 6} textAnchor="middle">
                  {formatCompact(g.revenue)}
                </text>
              )}
              {showLabel(i, groups.length, every) && (
                <text className="tick" x={MARGIN.left + i * slot + slot / 2} y={baseline + 16} textAnchor="middle">
                  {formatGroupKey(g.key).replace(/ (\d{2})(\d{2})$/, " ’$2")}
                </text>
              )}
              {/* The hit target: the whole slot, taller and wider than the column. */}
              <rect
                className="hit"
                x={MARGIN.left + i * slot}
                y={MARGIN.top}
                width={slot}
                height={plotHeight}
                tabIndex={0}
                aria-label={`${formatGroupKey(g.key)}: revenue ${formatAmount(g.revenue)}`}
                onMouseEnter={show}
                onFocus={show}
                onBlur={() => setTip(null)}
              />
            </g>
          );
        })}
        <line className="axis" x1={MARGIN.left} x2={width - MARGIN.right} y1={baseline} y2={baseline} />
      </svg>
      {tip !== null && <Tooltip tip={tip} boxWidth={width} />}
    </div>
  );
}

// Products or customers as horizontal bars, largest first, with long names
// kept readable (they wrap to the left of the bar instead of being cut).
function BarList({ groups }: { groups: SalesGroup[] }) {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const max = Math.max(...groups.map((g) => g.revenue), 1);

  return (
    <div className="chart" ref={box} onMouseLeave={() => setTip(null)}>
      <ol className="bars" aria-label="Revenue by group, largest first. The table below lists every value.">
        {groups.map((g, i) => {
          const show = (event: { currentTarget: HTMLElement }) => {
            const row = event.currentTarget.getBoundingClientRect();
            const outer = box.current?.getBoundingClientRect();
            setTip({ group: g, x: row.left - (outer?.left ?? 0) + row.width / 2, y: row.top - (outer?.top ?? 0) });
          };
          return (
            <li key={g.key} tabIndex={0} aria-label={`${g.key}: revenue ${formatAmount(g.revenue)}`} onMouseEnter={show} onFocus={show} onBlur={() => setTip(null)}>
              <span className="name" title={g.key}>
                {g.key}
              </span>
              <span className="track">
                <span className="fill" style={{ width: `${Math.max(1, (100 * g.revenue) / max)}%` }} />
                {i === 0 && <span className="value">{formatCompact(g.revenue)}</span>}
              </span>
            </li>
          );
        })}
      </ol>
      {tip !== null && <Tooltip tip={tip} boxWidth={box.current?.clientWidth ?? 560} />}
    </div>
  );
}

function Tooltip({ tip, boxWidth }: { tip: Tip; boxWidth: number }) {
  // Keep the tooltip inside the widget at either edge.
  const left = Math.min(Math.max(tip.x, 90), boxWidth - 90);
  return (
    <div className="tooltip" style={{ left, top: tip.y }} role="status">
      <strong>{formatGroupKey(tip.group.key)}</strong>
      <span>Revenue {formatAmount(tip.group.revenue)} ({tip.group.share_pct}%)</span>
      <span>
        {formatCount(tip.group.orders)} orders, {formatCount(tip.group.units)} units
      </span>
    </div>
  );
}

// Every value as a table: for screen readers, for copying, and for anyone
// who wants the exact numbers rather than bar lengths.
function NumbersTable({ result }: { result: SalesSummaryOutput }) {
  return (
    <details className="numbers">
      <summary>Show the numbers</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">{GROUP_LABELS[result.group_by]}</th>
            <th scope="col" className="num">
              Revenue
            </th>
            <th scope="col" className="num">
              Share
            </th>
            <th scope="col" className="num">
              Orders
            </th>
            <th scope="col" className="num">
              Units
            </th>
          </tr>
        </thead>
        <tbody>
          {result.groups.map((g) => (
            <tr key={g.key}>
              <td>{formatGroupKey(g.key)}</td>
              <td className="num">{formatAmount(g.revenue)}</td>
              <td className="num">{g.share_pct}%</td>
              <td className="num">{formatCount(g.orders)}</td>
              <td className="num">{formatCount(g.units)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
