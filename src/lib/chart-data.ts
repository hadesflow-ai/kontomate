// The charts' numbers, apart from their drawing (src/components/finance/charts.tsx): colours, "Other", scales, ticks.
// Pure functions, tested in src/test/charts.test.ts.
import { SERIES_COLORS } from "@/lib/format";
import { intlLocale } from "@/i18n";

/** A chart shows at most this many colours, "Other" included. */
const MAX_ROWS = 6;
/** The grey of "Other", in every chart. */
export const OTHER_COLOR = "hsl(var(--chart-other))";

/** One fixed colour per asset class, on every page (tokens in src/index.css, chosen so that any two can be told apart). */
const CLASS_TOKEN: Record<string, number> = { gold: 1, etf: 2, cash: 3, crypto: 4, bond: 5, stock: 6, fund: 7, silver: 8 };
export const assetClassColor = (cls: string) => (cls in CLASS_TOKEN ? SERIES_COLORS[CLASS_TOKEN[cls] - 1] : OTHER_COLOR);

export interface BreakdownRow {
  key: string;
  value: number;
  color: string;
  /** Whole percent of the rows with a colour; null for a debt, which has no share. */
  share: number | null;
  /** What "Other" is made of. */
  parts?: string[];
}

/** Whole percents that add up to 100 (the largest remainders are rounded up). */
function wholePercents(values: number[]): number[] {
  const sum = values.reduce((a, b) => a + b, 0) || 1;
  const exact = values.map((v) => (v / sum) * 100);
  const out = exact.map(Math.floor);
  const order = exact.map((v, i) => [v - out[i], i]).sort((a, b) => b[0] - a[0]);
  for (let left = 100 - out.reduce((a, b) => a + b, 0), i = 0; left > 0 && i < order.length; left--, i++) out[order[i][1]] += 1;
  return out;
}

/** Biggest first and "Other" last, at most six; amounts below zero (a debt) follow without a colour. */
export function breakdownRows(data: Record<string, number>, byClass: boolean): BreakdownRow[] {
  const all = Object.entries(data ?? {}).map(([key, v]) => ({ key, value: Number(v) })).filter((r) => r.value !== 0);
  const isRest = (key: string) => byClass && key === "other";
  const plus = all.filter((r) => r.value > 0).sort((a, b) => Number(isRest(a.key)) - Number(isRest(b.key)) || b.value - a.value);
  let rows: { key: string; value: number; parts?: string[] }[] = plus;
  if (plus.length > MAX_ROWS) {
    const rest = plus.slice(MAX_ROWS - 1);
    rows = [...plus.slice(0, MAX_ROWS - 1), { key: "other", value: rest.reduce((s, r) => s + r.value, 0), parts: rest.filter((r) => !isRest(r.key)).map((r) => r.key) }];
  }
  const shares = wholePercents(rows.map((r) => r.value));
  return [
    ...rows.map((r, i) => ({ ...r, share: shares[i], color: r.parts ? OTHER_COLOR : byClass ? assetClassColor(r.key) : SERIES_COLORS[i] })),
    ...all.filter((r) => r.value < 0).sort((a, b) => a.value - b.value).map((r) => ({ ...r, share: null, color: "transparent" })),
  ];
}

/** 1, 2, 2.5 or 5 times a power of ten: the smallest step that is at least `v`. */
function roundStep(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5].find((m) => m * p >= v * 0.999) ?? 10) * p;
}

/**
 * The money axis of a chart. Bars start at zero (`fromZero`). A line over time doesn't have to, but its axis always
 * spans at least a fifth of the amount, so a change of 1% never looks like a crash; close to zero it starts there too.
 */
export function moneyScale(values: number[], { fromZero = false, minSpan = 0.2 } = {}): { domain: [number, number]; ticks: number[] } {
  let lo = fromZero ? 0 : Infinity, hi = fromZero ? 0 : -Infinity;
  for (const v of values) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (!Number.isFinite(lo)) lo = hi = 0;
  const span = Math.max(hi - lo, Math.max(Math.abs(lo), Math.abs(hi)) * minSpan, 1);
  let from = (lo + hi - span) / 2, to = (lo + hi + span) / 2;
  if (lo >= 0 && from < span / 2) from = 0;
  if (hi <= 0 && to > -span / 2 && lo < 0) to = 0;
  const step = roundStep((to - from) / 4);
  const first = Math.floor(from / step + 1e-6), last = Math.ceil(to / step - 1e-6);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
  return { domain: [ticks[0], ticks[ticks.length - 1]], ticks };
}

/** An axis' numbers in one style: in full below 10,000, else as 12.5k or 1.5M, with the decimals its steps need. */
export function moneyTicks(ticks: number[]): (v: number) => string {
  const top = Math.max(...ticks.map(Math.abs)), step = Math.abs((ticks[1] ?? 1) - ticks[0]) || 1;
  const [unit, by] = top >= 1e6 ? ["M", 1e6] : top >= 1e4 ? ["k", 1e3] : ["", 1];
  const digits = [0, 1, 2, 3].find((d) => Math.abs(step / by - Number((step / by).toFixed(d))) < 1e-9) ?? 3;
  const f = new Intl.NumberFormat(intlLocale(), { minimumFractionDigits: 0, maximumFractionDigits: digits });
  return (v) => f.format(v / by) + (v === 0 ? "" : unit);
}

const DAY = 864e5;

/** Up to 7 ticks on a time axis (UTC days): every few days up to four months, first days of months beyond. */
export function timeTicks(from: number, to: number): { ticks: number[]; months: boolean } {
  const days = Math.round((to - from) / DAY);
  if (days <= 124) {
    const step = [1, 2, 5, 7, 14, 21].find((s) => days / s <= 6) ?? 28;
    return { months: false, ticks: Array.from({ length: Math.floor(days / step) + 1 }, (_, i) => to - i * step * DAY).reverse() };
  }
  const start = new Date(from), months = (new Date(to).getUTCFullYear() - start.getUTCFullYear()) * 12 + new Date(to).getUTCMonth() - start.getUTCMonth();
  const step = [1, 2, 3, 6, 12, 24, 60].find((s) => months / s <= 6) ?? 120;
  const ticks: number[] = [];
  for (let m = step >= 12 ? 12 - start.getUTCMonth() : step - (start.getUTCMonth() % Math.min(step, 12)); ; m += step) {
    const at = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 1);
    if (at > to) break;
    ticks.push(at);
  }
  return { ticks, months: true };
}

/** "Jul ’26" for "2026-07" or a time: with the apostrophe the year can't be read as a day. */
export function monthTick(period: string | number): string {
  const d = new Date(typeof period === "number" ? period : `${period.slice(0, 7)}-01T00:00:00Z`);
  const name = (month: "short" | "long") => new Intl.DateTimeFormat(intlLocale(), { month, timeZone: "UTC" }).format(d);
  const short = name("short");
  // Bulgarian has numbers for short months ("07"): the first letters of the name instead.
  return `${/^\d/.test(short) ? name("long").slice(0, 3) : short.replace(/\.$/, "")} ’${String(d.getUTCFullYear()).slice(2)}`;
}
