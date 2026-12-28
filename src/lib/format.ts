// Number / money / date formatting in the active UI language (src/i18n), EUR as the reporting currency.
import { intlLocale, tMaybe } from "@/i18n";

// useGrouping "always": some locales (bg, es, pl) would otherwise write 8747,50 but 17 375,00 (they only
// group 5+ digits). Older browsers read "always" as true and fall back to the locale default.
const ALWAYS_GROUP = "always" as unknown as boolean;
const cache = new Map<string, Intl.NumberFormat>();
function nf(min: number, max: number, currency?: string, group = true): Intl.NumberFormat {
  const key = `${intlLocale()}|${min}|${max}|${currency ?? ""}|${group}`;
  let f = cache.get(key);
  if (!f) {
    const base = { minimumFractionDigits: min, maximumFractionDigits: max, useGrouping: group && ALWAYS_GROUP };
    try {
      f = new Intl.NumberFormat(intlLocale(), currency ? { ...base, style: "currency", currency, currencyDisplay: "narrowSymbol" } : base);
    } catch {
      f = new Intl.NumberFormat(intlLocale(), base); // not an ISO currency (USDT, USDC): code appended below
    }
    cache.set(key, f);
  }
  return f;
}

/** What a hidden amount looks like (see src/lib/privacy.tsx). */
export const MASK = "****";
let hideValues = false;
/** Set only by PrivacyProvider. While true, personal amounts and quantities render as MASK. */
export const setHideValues = (hidden: boolean) => { hideValues = hidden; };
export const valuesHidden = () => hideValues;

export const toNumber = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Money in the UI language's style ("12 345,67 €", "€12,345.67"); `digits` decimals. */
function money(n: number, currency: string, minDigits: number, maxDigits: number, sign?: boolean): string {
  const code = (currency || "EUR").toUpperCase();
  const f = nf(minDigits, maxDigits, code);
  const isCurrencyFormat = f.resolvedOptions().style === "currency";
  const body = isCurrencyFormat ? f.format(Math.abs(n)) : `${f.format(Math.abs(n))} ${code}`;
  const prefix = n < 0 ? "−" : sign && n > 0 ? "+" : "";
  return `${prefix}${body}`;
}

/** Always two decimals. Masked while amounts are hidden. */
export function formatMoney(value: unknown, currency = "EUR", opts: { sign?: boolean } = {}): string {
  const n = toNumber(value);
  if (n === null) return "—";
  if (hideValues) return MASK;
  return money(n, currency, 2, 2, opts.sign);
}

export const formatEur = (value: unknown, opts: { sign?: boolean } = {}) => formatMoney(value, "EUR", opts);

export function formatNumber(value: unknown, maxDigits = 8): string {
  const n = toNumber(value);
  if (n === null) return "—";
  return nf(0, maxDigits).format(n);
}

/** A plain number for a form field, never masked (numText in lib/validate.ts, which reads it back). */
export const fieldNumber = (n: number, minDigits: number, group = true) => `${n < 0 ? "-" : ""}${nf(minDigits, 12, undefined, group).format(Math.abs(n))}`;

// Amounts in free text, with the currency behind or before them: "1 234,56 €", "−€1,234", "EUR 1,234.56", "**200.50** GBP",
// "1,2 млн. лв.", "0.5 BTC". The character before stays: no digit there, so "2026 500 €" keeps its year.
const CURRENCY = "(?:(?:US|CA|AU|A|C|R|S|HK|NZ|MX)?\\$(?:US|CA|AU|HK|NZ|MX)?|€|£(?:GB)?|¥|₺|₹|₩|₪|₱|฿|(?:"
  + "EUR|USD|GBP|CHF|BGN|RON|PLN|CZK|HUF|TRY|SEK|DKK|NOK|ISK|AUD|BRL|CAD|CNY|HKD|IDR|ILS|INR|JPY|KRW|MXN|MYR|NZD|PHP|SGD|THB|ZAR|CN¥|Rp|RM|R|"
  + "[Ee]uros?|евро|лв\\.?|лева|leva|zł|lei|leu|lej|L|Kč|Ft|N?[Kk]r\\.?|TL|BTC|ETH|SOL|XRP|ADA|DOT|BNB|LTC|DOGE|USDT|USDC)(?!\\p{L}))";
const NUMBER = "(?:\\d{1,3}(?:[ \\u00a0\\u202f.,'’]\\d{3})+|\\d+)(?:[.,]\\d+)?(?:[ \\u00a0]?(?:k|K|M|mln|mio|Mio|Tsd|tys|mii|mil|млн|хил)\\.?(?![\\p{L}.]))?";
const GAP = "([ \\u00a0\\u202f*_]{0,6})", SIGN = "[−+-]?";
const AMOUNT_IN_TEXT = new RegExp(`(^|[^\\d.,])(?:${SIGN}${NUMBER}${GAP}${CURRENCY}|${SIGN}${CURRENCY}${GAP}${SIGN}${NUMBER})`, "gu");

/** Masks amounts inside stored text (notifications, reports, chat, goal names) while amounts are hidden. Marks of bold text stay in pairs. */
export function maskAmounts(text: string, mask = MASK): string {
  if (!hideValues || !text) return text;
  return text.replace(AMOUNT_IN_TEXT, (_, before: string, gap1 = "", gap2 = "") => `${before}${mask}${(gap1 + gap2).replace(/[^*_]/g, "")}`);
}

/** How much of an asset the user holds — personal, so masked like money. */
export function formatQuantity(value: unknown, maxDigits = 8): string {
  if (hideValues && toNumber(value) !== null) return MASK;
  return formatNumber(value, maxDigits);
}

/** Market price (not masked): more decimals for small values (crypto, per-gram metals). */
export function formatPrice(value: unknown, currency = "EUR"): string {
  const n = toNumber(value);
  if (n === null) return "—";
  const digits = Math.abs(n) >= 100 ? 2 : Math.abs(n) >= 1 ? 4 : 6;
  return money(n, currency, 2, digits);
}

export function formatPct(value: unknown, opts: { sign?: boolean } = { sign: true }): string {
  const n = toNumber(value);
  if (n === null) return "—";
  const sign = n < 0 ? "−" : opts.sign && n > 0 ? "+" : "";
  return `${sign}${nf(0, 2).format(Math.abs(n))}%`;
}

const toDate = (value: unknown) => new Date(String(value).length === 10 ? `${value}T00:00:00` : String(value));

export function formatDate(value: unknown, withTime = false): string {
  if (!value) return "—";
  const d = toDate(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString(intlLocale(), { day: "2-digit", month: "2-digit", year: "numeric", ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}) });
}

export function formatShortDate(value: unknown): string {
  if (!value) return "—";
  const d = toDate(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString(intlLocale(), { day: "numeric", month: "short" });
}

/** "Thursday, 22 October" */
export function formatToday(): string {
  return new Date().toLocaleDateString(intlLocale(), { weekday: "long", day: "numeric", month: "long" });
}

export function formatRelative(value: unknown): string {
  if (!value) return tMaybe("time.never") ?? "—";
  const diff = (Date.now() - new Date(String(value)).getTime()) / 1000;
  if (diff < 60) return tMaybe("time.justNow") ?? "";
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto", style: "short" });
  if (diff < 3600) return rtf.format(-Math.floor(diff / 60), "minute");
  if (diff < 86400) return rtf.format(-Math.floor(diff / 3600), "hour");
  if (diff < 86400 * 30) return rtf.format(-Math.floor(diff / 86400), "day");
  return formatDate(value);
}

/** "2026-10" → "October 2026" in the UI language. */
export function formatPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return m ? new Date(y, m - 1, 1).toLocaleDateString(intlLocale(), { month: "long", year: "numeric" }) : period;
}

/** "2026-10" → "October" (month only, first letter capitalised) in the UI language. */
export function formatMonthName(period: string): string {
  const [y, m] = period.split("-").map(Number);
  if (!m) return period;
  const name = new Date(y, m - 1, 1).toLocaleDateString(intlLocale(), { month: "long" });
  return name.charAt(0).toLocaleUpperCase(intlLocale()) + name.slice(1);
}

export function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function shiftPeriod(period: string, delta: number): string {
  const [y, m] = period.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** A day as "2026-10-22", in the user's time zone (toISOString() gives the day in London). */
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const todayIso = () => isoDay(new Date());
export function daysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return isoDay(d);
}

/** A label map that reads translations ("assetClass.gold") on access, so it follows the UI language. */
function labelMap(prefix: string, keys: string[]): Record<string, string> {
  const read = (k: string) => tMaybe(`${prefix}.${k}`);
  return new Proxy({} as Record<string, string>, {
    get: (_t, k) => (typeof k === "string" ? read(k) : undefined),
    has: (_t, k) => typeof k === "string" && keys.includes(k),
    ownKeys: () => keys,
    getOwnPropertyDescriptor: (_t, k) =>
      typeof k === "string" && keys.includes(k) ? { enumerable: true, configurable: true, value: read(k) } : undefined,
  });
}

export const ASSET_CLASS_LABEL = labelMap("assetClass", ["cash", "crypto", "stock", "etf", "fund", "bond", "gold", "silver", "other"]);
export const PROVIDER_LABEL = labelMap("provider", ["enable_banking", "binance", "trading212", "ibkr", "kraken", "coinbase", "bybit", "etoro", "manual", "import"]);
export const FREQUENCY_LABEL = labelMap("frequency", ["weekly", "monthly", "quarterly", "yearly"]);

/** Series colours from the theme (--chart-1..8 in index.css), so they adapt to light and dark. Yellow first = the brand. */
export const SERIES_COLORS = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `hsl(var(--chart-${i}))`);
