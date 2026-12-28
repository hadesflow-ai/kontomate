import type { Account, Category, Transaction } from "@/lib/finance-types";
import { daysAgo, formatMoney, isoDay, todayIso, valuesHidden } from "@/lib/format";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";
import { amountError, dateError, MIN_DATE, numText, parseNum } from "@/lib/validate";

/**
 * The filters of the transactions list. They live in the page's address, so a link opens a chosen list and Back returns
 * to it: /accounts?account=3&from=2026-01-01&to=2026-01-31, /accounts?period=all, /accounts?direction=unknown.
 * With only a first day the list runs to the end of this month, like the counts and totals of the dashboard.
 */
export const PERIODS = ["30", "90", "365", "all", "custom"] as const;
export type Period = (typeof PERIODS)[number];
export interface TxFilters { period: Period; from: string; to: string; account: string; category: string; direction: string }
export const NO_FILTERS: TxFilters = { period: "30", from: "", to: "", account: "", category: "", direction: "" };

/** Payments whose direction the bank didn't say are looked for in all years: each is a question to answer. */
const usualPeriod = (direction: string): Period => (direction === "unknown" ? "all" : NO_FILTERS.period);

const endOfMonth = (now = new Date()) => isoDay(new Date(now.getFullYear(), now.getMonth() + 1, 0));

export function readFilters(p: URLSearchParams): TxFilters {
  const get = (key: string, valid: RegExp) => { const v = p.get(key) ?? ""; return valid.test(v) ? v : ""; };
  const day = (key: string) => { const v = p.get(key) ?? ""; return dateError(v) ? "" : v; };
  const direction = get("direction", /^(in|out|unknown)$/);
  const rest = { account: get("account", /^\d+$/), category: get("category", /^(\d+|none)$/), direction };
  const from = day("from"), to = day("to");
  if (from || to) return { period: "custom", from: from || MIN_DATE, to: to || endOfMonth(), ...rest };
  return { period: (get("period", /^(30|90|365|all)$/) as Period) || usualPeriod(direction), from: "", to: "", ...rest };
}

/** /accounts?add=1 opens the "Add account" dialog over the page (the menu's "By hand", the welcome guide). */
export const asksToAdd = (p: URLSearchParams) => p.has("add");

export function filterQuery(f: TxFilters, add = false): URLSearchParams {
  const p = new URLSearchParams();
  for (const key of ["account", "category", "direction"] as const) if (f[key]) p.set(key, f[key]);
  if (f.period === "custom") { p.set("from", f.from); p.set("to", f.to); }
  else if (f.period !== usualPeriod(f.direction)) p.set("period", f.period);
  if (add) p.set("add", "1");
  return p;
}

/** "30 days" are today and the 29 before it, as in the dashboard's cash flow. */
const firstDay = (period: Period) => (period === "all" ? MIN_DATE : daysAgo(Number(period) - 1));

export function changeFilters(f: TxFilters, change: Partial<TxFilters>): TxFilters {
  const next = { ...f, ...change };
  if (change.direction !== undefined && f.period === usualPeriod(f.direction)) next.period = change.period ?? usualPeriod(next.direction);
  if (next.period !== "custom") return { ...next, from: "", to: "" };
  // A range of one's own starts from the days shown now (a year of "All").
  return f.period === "custom" ? next : { ...next, from: change.from ?? firstDay(f.period === "all" ? "365" : f.period), to: change.to ?? todayIso() };
}

/** Every period but a range of one's own is open towards the future: a bank may date a payment tomorrow. */
export function listParams(f: TxFilters, search: string) {
  return {
    from: f.period === "custom" ? f.from : firstDay(f.period), to: f.period === "custom" ? f.to : "2999-12-31",
    account_id: f.account || undefined, category_id: f.category || undefined, direction: f.direction || undefined, q: search.trim() || undefined,
  };
}

export const activeFilters = (f: TxFilters) => [f.period !== NO_FILTERS.period, f.account, f.category, f.direction].filter(Boolean).length;

/** "DSK: Savings"; one name when both are the same. */
export const accountName = (a: Pick<Account, "platform" | "name">) =>
  (a.platform === a.name ? displayName(a.name) : `${displayName(a.platform)}: ${displayName(a.name)}`);

/** A transaction as its form holds it. `side`: money out or in, "" while the bank didn't say. */
export interface TxForm {
  account: string; side: "in" | "out" | ""; amount: string; day: string; payee: string; description: string; note: string; category: string;
}
export const newForm = (account: string, day = todayIso()): TxForm =>
  ({ account, side: "out", amount: "", day, payee: "", description: "", note: "", category: "" });

/** While amounts are hidden the field starts empty, and empty means unchanged. */
export const formOf = (tx: Transaction): TxForm => ({
  account: String(tx.account_id), side: tx.direction_unknown ? "" : tx.amount < 0 ? "out" : "in",
  amount: valuesHidden() ? "" : numText(Math.abs(tx.amount)), day: tx.booked_at.slice(0, 10),
  payee: tx.counterparty ?? "", description: tx.description ?? "", note: tx.note ?? "", category: tx.category_id ? String(tx.category_id) : "",
});

export const kindOf = (id: string, categories: Category[]) => categories.find((c) => String(c.id) === id)?.kind;

/** The other side: a category of the first one doesn't come along (a refund's category can be chosen again). */
export function turn(form: TxForm, side: "in" | "out", categories: Category[]): TxForm {
  const wrong = side === "in" ? "expense" : "income";
  return { ...form, side, category: form.side && form.side !== side && kindOf(form.category, categories) === wrong ? "" : form.category };
}

/** What the bank sent for the fields the user changed. `direction_unknown`: the amount came without a side, so it is above zero either way. */
export type BankValues = Partial<Pick<Transaction, "booked_at" | "amount" | "description" | "counterparty">> & { direction_unknown?: boolean };

/** The bank's amount as the form shows it, with its side if the bank gave one: "+€50.00". Nothing while amounts are hidden, nor when the row says the same. */
export function bankAmount(bank: BankValues, tx: Transaction): string | undefined {
  const amount = Number(bank.amount), sign = !bank.direction_unknown;
  if (bank.amount === undefined || valuesHidden() || amount === (sign ? tx.amount : Math.abs(tx.amount))) return undefined;
  return formatMoney(amount, tx.currency, { sign });
}

/** Back to the bank's amount and side; without a side from the bank the form's own stays. */
export function withBankAmount(form: TxForm, bank: BankValues, categories: Category[]): TxForm {
  const amount = Number(bank.amount);
  return { ...(bank.direction_unknown ? form : turn(form, amount < 0 ? "out" : "in", categories)), amount: numText(Math.abs(amount)) };
}

const typedAmount = (form: TxForm, tx?: Transaction) => (tx && !form.amount.trim() ? Math.abs(tx.amount) : parseNum(form.amount));
const isSameAmount = (form: TxForm, tx: Transaction) => Math.abs(typedAmount(form, tx) - Math.abs(tx.amount)) < 0.00005;

/** What still keeps the form from being saved, by field. `tx`: the transaction being corrected. */
export function formErrors(form: TxForm, tx?: Transaction): Partial<Record<"amount" | "day" | "description" | "side", string>> {
  const last = tx && tx.booked_at.slice(0, 10) > todayIso() ? tx.booked_at.slice(0, 10) : todayIso();
  const needed = t("common.fillIn");
  const errors = {
    amount: amountError(form.amount, { positive: true }) ?? (form.amount.trim() || (tx && valuesHidden()) ? undefined : needed),
    day: form.day ? dateError(form.day, { max: last }) : needed,
    description: !tx && !form.description.trim() ? needed : undefined,
    side: tx?.direction_unknown && !form.side && !isSameAmount(form, tx) ? t("accounts.chooseSide") : undefined,
  };
  return Object.fromEntries(Object.entries(errors).filter(([, text]) => text));
}

const signed = (form: TxForm, tx?: Transaction) => typedAmount(form, tx) * (form.side === "out" ? -1 : 1);

/** For transactions.add. */
export const newTransaction = (form: TxForm) => ({
  account_id: form.account || undefined, amount: signed(form), description: form.description.trim(), counterparty: form.payee.trim() || undefined,
  note: form.note.trim() || undefined, category_id: form.category || null, booked_at: form.day,
});

/** For transactions.update: only what the user changed, so the rest still follows the bank. */
export function changed(tx: Transaction, form: TxForm): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  const text = (key: "description" | "counterparty" | "note", v: string) => { if (v.trim() !== (tx[key] ?? "").trim()) c[key] = v.trim() || null; };
  const side = tx.direction_unknown ? "" : tx.amount < 0 ? "out" : "in";
  if (form.side && (form.side !== side || !isSameAmount(form, tx))) c.amount = signed(form, tx);
  if (form.day !== tx.booked_at.slice(0, 10)) c.booked_at = form.day;
  text("description", form.description);
  text("counterparty", form.payee);
  text("note", form.note);
  if (form.category !== (tx.category_id ? String(tx.category_id) : "")) c.category_id = form.category || null;
  return c;
}
