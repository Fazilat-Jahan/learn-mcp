// Number and date formatting for the widgets. Pure functions (no DOM), so the
// tests can check them in the Workers runtime.

// Amounts come in the company's currency (PKR for the demo data). The tools
// don't send a currency code, so the widgets show plain grouped numbers.
const amount = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export const formatAmount = (value: number): string => amount.format(value);
export const formatCount = (value: number): string => whole.format(value);
// For chart axes and bar labels, where space is short: 4.2M, 830K.
export const formatCompact = (value: number): string => compact.format(value);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-11" -> "Nov 2026". Anything else (a product or customer) is returned as is.
export function formatGroupKey(key: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (match === null) return key;
  const month = MONTHS[Number(match[2]) - 1];
  return month === undefined ? key : `${month} ${match[1]}`;
}

// The scale of a bar chart: a "nice" top value (1, 2 or 5 times a power of
// ten) at or above the largest value, and the evenly spaced ticks up to it.
// It takes the SMALLEST round step that needs at most tickCount + 1 intervals,
// so the top stays close to the data (4.19M gets 5M, not 6M or 8M).
export function niceScale(max: number, tickCount = 4): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const power = 10 ** Math.floor(Math.log10(max / tickCount));
  const step = [1, 2, 2.5, 5, 10, 20].map((m) => m * power).find((s) => Math.ceil(max / s) <= tickCount + 1) ?? 20 * power;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= top + step / 2; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return { top, ticks };
}
