// The sales chart's logic, apart from React so the tests can check it.
import type { GroupBy, SalesSummaryOutput } from "../../src/schemas/sales";

// The arguments to switch the chart to another grouping: the SAME period as
// the chart on screen, a new group_by. Never a company ID.
export function regroupArgs(result: Pick<SalesSummaryOutput, "period">, groupBy: GroupBy): Record<string, unknown> {
  const args: Record<string, unknown> = { group_by: groupBy, limit: groupBy === "month" ? 12 : 10 };
  if (result.period.from !== null) args.from = result.period.from;
  if (result.period.to !== null) args.to = result.period.to;
  return args;
}

// A column that grows from the baseline with a 4px rounded top (the data
// end) and square bottom corners (the baseline), as an SVG path.
export function columnPath(x: number, width: number, top: number, baseline: number, radius = 4): string {
  const r = Math.max(0, Math.min(radius, width / 2, baseline - top));
  return [
    `M${x},${baseline}`,
    `V${top + r}`,
    `Q${x},${top} ${x + r},${top}`,
    `H${x + width - r}`,
    `Q${x + width},${top} ${x + width},${top + r}`,
    `V${baseline}`,
    "Z",
  ].join(" ");
}

// Which month labels to print on the x axis, so they never collide: every
// label when there is room, otherwise every 2nd, 3rd... always keeping the
// last (the latest month, usually the one people ask about).
export function labelEvery(count: number, slotWidth: number, labelWidth = 52): number {
  if (count <= 0 || slotWidth <= 0) return 1;
  return Math.max(1, Math.ceil(labelWidth / slotWidth));
}

export function showLabel(index: number, count: number, every: number): boolean {
  return (count - 1 - index) % every === 0;
}

export const GROUP_LABELS: Record<GroupBy, string> = { month: "Month", product: "Product", customer: "Customer" };
