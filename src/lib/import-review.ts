/** An import under review: what was read from the files, what the user changed in it, and what is sent when saving. */
import { amountError, dateError, quantityError, typedNumber, type Typed } from "@/lib/validate";

export type Kind = "transactions" | "holdings" | "purchases";

export interface TxRow {
  date: string; amount: Typed; description: string; counterparty?: string | null; currency?: string | null;
  /** The account has this payment already, or one like it on another day (transactions.import_check). */
  mark?: "existing" | "likely";
  /** The user's own tick. Without one, a marked row is left out. */
  skip?: boolean;
}
export interface HoldingRow { symbol: string; name: string; asset_class: string; quantity: Typed; avg_cost?: Typed; price?: Typed; currency: string }
export interface PurchaseRow {
  date: string; symbol: string; name?: string | null; asset_class?: string | null; quantity: Typed; ref?: string | null; line?: number | null;
  unit_price?: number | null; total: Typed; currency: string;
  /** The file the row came from (review only). */
  file?: string; sha?: string;
}
export type Row = TxRow | HoldingRow | PurchaseRow;

/** What reading one file gave (POST /api/import-extract). */
export interface Extracted {
  platform?: string | null; currency?: string | null; notes?: string | null; rows?: Row[];
  iban?: string | null; period?: { from: string; to: string } | null;
  /** A card: minus what is owed. */
  closing_balance?: { amount: number; date?: string | null } | null;
  warnings?: ImportWarning[];
}
/** Rows may be missing: the AI's answer was cut, a part of the file failed, or fewer rows than lines with amounts. */
export interface ImportWarning { code: "answer_cut" | "part_failed" | "rows_missing"; file: string; rows?: number; lines?: number; failed?: number; parts?: number }
/** A file that was read, by the SHA-256 of its bytes: sent with the save, so it can never be imported twice. */
export interface Source { sha256: string; name: string; rows: number }
/** A position the platform has and the file doesn't list (portfolio.import_check). */
export interface Position { id: number; symbol: string; name: string; asset_class: string; quantity: number | string; value_eur: number | string | null }

export interface Review {
  kind: Kind;
  rows: Row[];
  sources: Source[];
  note: string | null;
  warnings: ImportWarning[];
  /** Files that couldn't be read, next to others that could. */
  failed: { name: string; error: string }[];
  /** What the statement says about itself. */
  iban: string | null; period: { from: string; to: string } | null; currency: string | null;
  /** The account was picked by the statement's IBAN, not by the user. */
  pickedByIban: boolean;
  /** The currency of the amounts when the user corrects it. */
  amountsIn: string | null;
  /** The balance at the end: a number as the bank counts it (a card: minus what is owed), or the text while it is typed. */
  closing: Typed; closingDate: string | null;
  /** Positions the file doesn't list; undefined while not known. */
  missing?: Position[]; keepMissing: boolean;
  /** Why it wasn't saved. */
  problem: string | null;
}

/** Whether a row is left out. What the account already has is never stored again, ticked or not. */
export const isSkipped = (r: TxRow) => r.mark === "existing" || (r.skip ?? r.mark === "likely");

// The cells of a row that can't be saved: a real date 1900-2100, quantity > 0, prices and totals not negative,
// everything within 1e12. The server checks the same (row_invalid / purchase_row_invalid).
export type RowErrors = Partial<Record<"date" | "amount" | "quantity" | "avg_cost" | "price" | "total", string>>;
const required = (v: Typed) => (typedNumber(v) === null ? "?" : v);
export function rowErrors(kind: Kind, row: Row): RowErrors {
  if (kind === "transactions") {
    const r = row as TxRow;
    return isSkipped(r) ? {} : { date: dateError(r.date || "?"), amount: amountError(required(r.amount), { negative: true }) };
  }
  if (kind === "purchases") {
    const r = row as PurchaseRow;
    return { date: dateError(r.date || "?"), quantity: quantityError(required(r.quantity)), total: amountError(r.total) };
  }
  const r = row as HoldingRow;
  return { quantity: quantityError(required(r.quantity)), avg_cost: amountError(r.avg_cost, { kind: "quantity" }), price: amountError(r.price, { kind: "quantity" }) };
}
/** The first row that can't be saved: its number and what is wrong. */
export function badRow(review: Review): { row: number; error: string } | undefined {
  for (const [i, r] of review.rows.entries()) {
    const error = Object.values(rowErrors(review.kind, r)).find(Boolean);
    if (error) return { row: i + 1, error };
  }
  return undefined;
}

/** How many rows a save would store. */
export const rowsToSave = (review: Review) => (review.kind === "transactions" ? (review.rows as TxRow[]).filter((r) => !isSkipped(r)).length : review.rows.length);

/** A row's currency when it isn't the statement's own (a card payment abroad). */
export const foreignCurrency = (review: Review, r: TxRow) => (r.currency && r.currency !== review.currency ? r.currency : null);

/** Every row of the statement in its order, the ones left out with skip: they still count when repeats are matched. */
export const statementRows = (review: Review, currency: string) => (review.rows as TxRow[]).map((r) => ({
  date: r.date, amount: typedNumber(r.amount), description: r.description, counterparty: r.counterparty ?? null,
  currency: foreignCurrency(review, r) ?? currency, ...(isSkipped(r) && { skip: true }),
}));
export const positionRows = (review: Review) => (review.rows as HoldingRow[]).map((r) => ({ ...r,
  quantity: typedNumber(r.quantity, "quantity"), avg_cost: typedNumber(r.avg_cost, "quantity"), price: typedNumber(r.price, "quantity") }));
/** Each lot says which file it came from, so undoing that file's import removes exactly its lots. */
export const purchaseRows = (review: Review) => (review.rows as PurchaseRow[]).map(({ file: _file, sha, ...r }) => ({ ...r,
  quantity: typedNumber(r.quantity, "quantity"), total: typedNumber(r.total), file_sha256: sha }));

/** The files behind the rows that are saved (one whose rows were all removed isn't recorded). */
export function savedSources(review: Review): Source[] {
  if (review.kind !== "purchases") return review.sources.slice(0, 1).map((s) => ({ ...s, rows: rowsToSave(review) }));
  return review.sources.map((s) => ({ ...s, rows: (review.rows as PurchaseRow[]).filter((r) => r.sha === s.sha256).length })).filter((s) => s.rows > 0);
}

/** The balance at the end of the statement as the bank counts it; null without one, NaN when the text isn't a number. */
export function closingAmount(review: Review, isCard: boolean): number | null {
  const n = typedNumber(review.closing);
  return typeof review.closing === "string" && isCard && n ? -n : n;
}
/** The day of that balance: the statement's own, else the end of its period, else its last row. */
export function closingDay(review: Review): string {
  return review.closingDate ?? review.period?.to ?? (review.rows as TxRow[]).reduce((last, r) => (r.date > last ? r.date : last), "");
}

const WRITTEN: Record<string, string> = { "€": "EUR", EURO: "EUR", EUROS: "EUR", ЕВРО: "EUR", ЛВ: "BGN", ЛЕВ: "BGN", ЛЕВА: "BGN", LV: "BGN", LEV: "BGN", LEVA: "BGN",
  $: "USD", US$: "USD", "£": "GBP", ZŁ: "PLN", LEI: "RON" };
/** A currency as a statement writes it ("€", "лв.") as its code, like api.currency_code; null when it isn't readable. */
export function currencyCode(v: string | null | undefined): string | null {
  const x = (v ?? "").toUpperCase().replace(/^[\s.]+|[\s.]+$/g, "");
  return WRITTEN[x] ?? (/^[A-Z]{3}$/.test(x) ? x : null);
}

/** The stored form of an IBAN (api.short_iban): country and last 4 characters, "BG…5501"; null when it isn't one. */
export function shortIban(v: string | null | undefined): string | null {
  const x = (v ?? "").replace(/\s+/g, "").toUpperCase();
  return /^[A-Z]{2}…[A-Z0-9]{4}$/.test(x) ? x : /^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(x) ? `${x.slice(0, 2)}…${x.slice(-4)}` : null;
}
