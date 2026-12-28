// Inline checks for form fields. Each returns the translated error text, or
// undefined when the value is fine; an empty field is fine here (a required field keeps Save disabled
// on its own). The same limits are enforced on the server by api.check_* in db/kontomate-api.sql,
// with the same error codes.
import { intlLocale, tMaybe } from "@/i18n";
import { fieldNumber, valuesHidden } from "@/lib/format";

export const MAX_AMOUNT = 1e12;
export const MIN_DATE = "1900-01-01";
export const MAX_DATE = "2100-12-31";
export const MAX_ODOMETER = 9_999_999;

const msg = (code: string, param?: string | number) => tMaybe(`error.${code}`, { param: String(param ?? "") }) ?? code;

/** What a field holds, for a text that can be read two ways (parseNum). A price for one unit counts as a quantity. */
export type NumberKind = "money" | "quantity";

// The app's language decides what "." and "," mean when a text doesn't show it.
const marks = new Map<string, { group: string; decimal: string }>();
function localeMarks() {
  const locale = intlLocale();
  if (!marks.has(locale)) {
    const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
    const mark = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    marks.set(locale, { group: mark("group"), decimal: mark("decimal") });
  }
  return marks.get(locale)!;
}

/**
 * Currencies as people write them next to an amount. No words for thousands or millions: those must stay an error. No
 * leva either: Bulgaria uses the euro, and 100 leva aren't 100 euros.
 */
const WORD = "(?:\\p{Sc}|(?!BGN|LEV)[A-Z]{3,4}|[Ee]uros?|eur|евро|zł|le[iuj]|L|Kč|Ft|kr\\.?)";
const WORD_BEFORE = new RegExp(`^([-+]?) ?${WORD} ?`, "u"), WORD_BEHIND = new RegExp(` ?${WORD}$`, "u");

/**
 * A number typed or pasted by the user ("12,5", "1 234.56", "−€1,234.56"); NaN when it isn't one.
 * With both marks the last one is the decimal mark; spaces and apostrophes only group. A single mark is the decimal
 * mark too, unless exactly three digits follow it and it could group them ("1,234"): then the app's language decides,
 * and for a mark that language doesn't use, the kind of field: thousands for money, decimals for a quantity.
 */
export function parseNum(v: string, kind: NumberKind = "money"): number {
  const s = v.trim().replace(/[−–]/g, "-").replace(/[\s'’]+/g, " ").replace(WORD_BEHIND, "").replace(WORD_BEFORE, "$1");
  if (/^[-+]?(\d+[.,]?\d*|[.,]\d+)e[-+]?\d+$/i.test(s)) return Number(s.replace(",", ".")); // 1e-7, as JavaScript writes it
  const [, sign, body] = /^([-+]?) ?([\d., ]+)$/.exec(s) ?? [];
  if (body === undefined) return NaN;
  const at = Math.max(body.lastIndexOf(","), body.lastIndexOf("."));
  const mark = body[at];
  const { group, decimal } = localeMarks();
  const groups = /^[1-9]\d{0,2}[.,]\d{3}$/.test(body) && mark !== decimal && (mark === group || kind === "money");
  const isDecimal = at >= 0 && body.indexOf(mark) === at && !groups;
  const whole = isDecimal ? body.slice(0, at) : body, rest = isDecimal ? body.slice(at + 1) : "";
  if (!/^(\d*|\d{1,3}([., ])\d{3}(\2\d{3})*)$/.test(whole) || !/^\d*$/.test(rest) || !/\d/.test(whole + rest)) return NaN;
  return Number(`${sign}${whole.replace(/\D/g, "") || 0}.${rest || 0}`);
}

/**
 * A number as a field shows it, in the language's style; parseNum reads it back. Not masked, no currency. The text can
 * only mean one number: money has two decimals ("1,234.00") or four ("1.2340"), a quantity isn't grouped ("1234").
 */
export function numText(n: number, kind: NumberKind = "money"): string {
  if (kind === "quantity") return fieldNumber(n, 0, false);
  const text = fieldNumber(n, 2);
  return /[.,]\d{3}$/.test(text) ? fieldNumber(n, 4) : text;
}

/** The typed text as the number it was understood as ("1,234" → "1,234.00"); a text that isn't one stays as it is. */
export function tidyNumber(text: string, kind: NumberKind = "money"): string {
  const n = parseNum(text, kind);
  return Number.isFinite(n) ? numText(n, kind) : text;
}

/**
 * The number of an edit form after its unit changed (a currency, an asset). While amounts are hidden, nobody sees that
 * it is still the one of the old unit: it has to be typed again. Back in the saved unit it is the saved one.
 */
export const inUnit = (unit: string, saved: { n?: number | null; unit?: string }, text: string, kind: NumberKind = "money"): string =>
  !valuesHidden() || !saved.n ? text : unit === saved.unit ? numText(saved.n, kind) : "";

/** A number that can be edited: the number itself, or the text while it is typed. */
export type Typed = string | number | null | undefined;
const isBlank = (v: Typed) => v === null || v === undefined || (typeof v === "string" && !v.trim());
const read = (v: Typed, kind: NumberKind) => (typeof v === "number" ? v : parseNum(v ?? "", kind));
/** Its value: null when it is empty, NaN when the text isn't a number. */
export const typedNumber = (v: Typed, kind: NumberKind = "money"): number | null => (isBlank(v) ? null : read(v, kind));
/** What its field shows. */
export const typedText = (v: Typed, kind: NumberKind = "money"): string => (typeof v !== "number" ? v ?? "" : Number.isFinite(v) ? numText(v, kind) : "");

/** An amount: a number up to 1e12 either way; negative only with `negative`, zero not with `positive`. */
export function amountError(v: Typed, opts: { negative?: boolean; positive?: boolean; kind?: NumberKind } = {}): string | undefined {
  if (isBlank(v)) return undefined;
  const n = read(v, opts.kind ?? "money");
  if (!Number.isFinite(n) || Math.abs(n) > MAX_AMOUNT) return msg("invalid_amount");
  if (n < 0 && !opts.negative) return msg("negative_amount");
  if (n === 0 && opts.positive) return msg("positive_number");
  return undefined;
}

/** A quantity (units, grams): more than 0 and at most 1e12. */
export function quantityError(v: Typed): string | undefined {
  if (isBlank(v)) return undefined;
  const n = read(v, "quantity");
  return Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT ? undefined : msg("invalid_quantity");
}

/** A percentage: more than 0 and at most `max`. */
export function percentError(v: string, max = 100): string | undefined {
  if (!v.trim()) return undefined;
  const n = parseNum(v);
  return Number.isFinite(n) && n > 0 && n <= max ? undefined : msg("invalid_percent", max);
}

/** A YYYY-MM-DD date (what <input type="date"> gives) between 1900 and 2100, or narrower with min/max. */
export function dateError(v: string, opts: { min?: string; max?: string } = {}): string | undefined {
  if (!v) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  const real = /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  return real && v >= (opts.min ?? MIN_DATE) && v <= (opts.max ?? MAX_DATE) ? undefined : msg("invalid_date");
}

/** A whole number between min and max (a day of the month, an odometer), with the error code to show. */
export function intError(v: string, min: number, max: number, code: string): string | undefined {
  if (!v.trim()) return undefined;
  const n = Number(v.trim());
  return /^\d+$/.test(v.trim()) && n >= min && n <= max ? undefined : msg(code);
}

/** aria props that tie an input to the error <Field> renders under it (id-error). */
export const invalidProps = (id: string, error: string | undefined) => ({
  "aria-invalid": !!error,
  "aria-describedby": error ? `${id}-error` : undefined,
});
