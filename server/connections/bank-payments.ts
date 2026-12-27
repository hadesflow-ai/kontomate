/**
 * Payments as a bank lists them (Enable Banking) → rows for sync.store: which ones count, which way the money went,
 * and an id that is the same every time the bank lists the payment.
 */
import { sameIban } from "./iban";
import { num, type SyncTransaction } from "./types";

export interface EbTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator?: "CRDT" | "DBIT" | string | null;
  status?: string | null;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  creditor_account?: { iban?: string | null } | null;
  debtor_account?: { iban?: string | null } | null;
  remittance_information?: string[] | null;
  note?: string | null;
}

/** How each transaction's direction was decided, and the debit/credit flags the bank sent (no personal data). */
export interface DirectionStats { by_iban: number; by_sign: number; by_indicator: number; by_name: number; unknown: number; indicators: Record<string, number> }
export const newStats = (): DirectionStats => ({ by_iban: 0, by_sign: 0, by_indicator: 0, by_name: 0, unknown: 0, indicators: {} });

/** Whose account it is: its IBAN (full, or as stored: country and last 4) and the holder's name, where known. */
export interface Owner { iban?: string | null; name?: string | null }

const norm = (s?: string | null) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toUpperCase();
/** "IVANOV  Ivan" and "Ivan Ivanov" are one person. */
const words = (s?: string | null) => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");
const flagOf = (t: EbTransaction): "D" | "C" | "" => {
  const flag = norm(t.credit_debit_indicator);
  if (["DBIT", "DEBIT", "DBT", "D"].includes(flag)) return "D";
  return ["CRDT", "CREDIT", "CRD", "C"].includes(flag) ? "C" : "";
};

/**
 * Money out or in; null when nothing the bank sent says so. Some banks (Postbank BG) send every amount positive and no
 * usable debit/credit flag, so: our IBAN as payer or payee first, then a negative amount, then the flag in any
 * spelling, then the one party that is named and isn't the account holder.
 */
export function direction(t: EbTransaction, own: Owner, stats: DirectionStats): "out" | "in" | null {
  const flag = norm(t.credit_debit_indicator) || "(none)";
  stats.indicators[flag] = (stats.indicators[flag] ?? 0) + 1;
  const paid = sameIban(own.iban, t.debtor_account?.iban), received = sameIban(own.iban, t.creditor_account?.iban);
  if (paid !== received) { stats.by_iban++; return paid ? "out" : "in"; }
  if (num(t.transaction_amount.amount) < 0) { stats.by_sign++; return "out"; }
  if (flagOf(t)) { stats.by_indicator++; return flagOf(t) === "D" ? "out" : "in"; }
  const payer = words(t.debtor?.name), payee = words(t.creditor?.name), holder = words(own.name);
  const byHolder = !!holder && (payer === holder) !== (payee === holder);
  if (byHolder || !payer !== !payee) { stats.by_name++; return (byHolder ? payer === holder : !payer) ? "out" : "in"; }
  stats.unknown++;
  return null;
}

/** Booked, pending, or null for what never happened (cancelled, refused) or hasn't yet (scheduled). */
export function paymentState(t: EbTransaction, today: string): "booked" | "pending" | null {
  switch (norm(t.status)) {
    case "BOOK": return "booked";
    case "PDNG": case "HOLD": return "pending"; // on hold: money the bank has blocked, like a card payment on its way
    case "CNCL": case "RJCT": case "SCHD": return null;
    // "Other", or none: booked once the bank gives it a booking day that has come.
    default: return t.booking_date && t.booking_date.slice(0, 10) <= today ? "booked" : "pending";
  }
}

const dateOf = (t: EbTransaction) => t.booking_date || t.value_date || t.transaction_date || "";
const textOf = (t: EbTransaction) => [t.remittance_information ?? []].flat().filter(Boolean).join(" ").trim() || t.note || null;

async function hash(prefix: string, parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("|")));
  return prefix + Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The bank's reference, unless it is a placeholder ("NOTPROVIDED") or so short that it must repeat. */
function referenceOf(t: EbTransaction): string {
  const ref = (t.entry_reference ?? "").trim();
  return ref.length >= 6 && /[1-9]/.test(ref) ? ref : "";
}

interface Payment {
  t: EbTransaction;
  /** Where the bank lists it. */
  page: number;
  place: number;
  pending: boolean;
  reference: string;
  /** Day, amount and currency as the bank gives them: a booked payment never changes these. */
  facts: string[];
  /** …with everything else that tells two payments of one day apart. */
  content: string[];
}

/**
 * The ids. Enable Banking: transaction_id "may change if the list of transactions is retrieved again", so it is never
 * used; entry_reference is meant to be unique, but "some provide duplicate values" (a payment and its fee, the same
 * standing order every month). So a booked payment is its reference plus its day, amount and currency, and a repeated
 * reference can't overwrite another payment, not even in a later read. Without a usable reference, or where these are
 * still the same for two payments of a day, it is the whole content; equal ones are numbered.
 */
async function identify(list: Payment[]): Promise<{ id: string; others: string[] }[]> {
  const count = (ids: (string | null)[]) => ids.reduce((m, id) => (id ? m.set(id, (m.get(id) ?? 0) + 1) : m), new Map<string, number>());
  // A pending payment has a reference only if it keeps it (Enable Banking), but its day and amount may change.
  const references = await Promise.all(list.map((p) => (p.reference ? (p.pending ? hash("p-", [p.reference]) : hash("e-", [p.reference, ...p.facts])) : null)));
  const seen = count(references);
  const booked = count(list.map((p) => (p.pending ? null : p.reference)));
  const contents = await Promise.all(list.map((p) => hash("c-", p.content)));
  const n = new Map<string, number>();
  return Promise.all(list.map(async (p, i) => {
    const k = (n.get(contents[i]) ?? 0) + 1;
    n.set(contents[i], k);
    const content = k > 1 ? `${contents[i]}#${k}` : contents[i];
    const reference = references[i];
    const asPending = !p.pending && booked.get(p.reference) === 1 ? await hash("p-", [p.reference]) : null;
    return {
      id: reference && seen.get(reference) === 1 ? reference : content,
      others: [content, asPending && !seen.has(asPending) ? asPending : null].filter((x) => x !== null),
    };
  }));
}

/**
 * The ids 0.1.2 may have stored each payment under: transaction_id, else entry_reference, else a hash of day, signed
 * amount, text, other party and state (its sign could be wrong, so both). An id the list repeats is left out: its
 * numbers ("#2") went by the position in the list, so it says nothing about which payment is meant.
 */
async function idsOf012(list: Payment[]): Promise<string[][]> {
  const times = new Map<string, number>();
  for (const { t } of list) for (const id of new Set([t.transaction_id, t.entry_reference])) if (id) times.set(id, (times.get(id) ?? 0) + 1);
  const numbered = new Map<string, number>();
  const out: string[][] = [];
  for (const { t } of list) {
    const ids = [t.entry_reference, t.transaction_id].filter((id): id is string => !!id && times.get(id) === 1).map((id) => id.slice(0, 200));
    const amount = Math.abs(num(t.transaction_amount.amount));
    for (const [signed, party] of [[amount * -1, t.creditor?.name], [amount, t.debtor?.name]] as const) {
      for (const state of ["b", "p"]) {
        const id = await hash("h-", [dateOf(t), String(signed), textOf(t) ?? "", party || "", state]);
        const k = (numbered.get(id) ?? 0) + 1;
        numbered.set(id, k);
        ids.push(k > 1 ? `${id}#${k}` : id);
      }
    }
    out.push(ids);
  }
  return out;
}

/** An entry the bank lists twice: again on the next page, or as pending although it is booked by now. */
function isRepeat(p: Payment, first: Payment): boolean {
  const sameReference = !!p.reference && p.reference === first.reference;
  if (p.pending !== first.pending) return sameReference && p.pending && p.facts.slice(1).join() === first.facts.slice(1).join();
  return p.page !== first.page && (sameReference || (!!p.t.transaction_id && p.t.transaction_id === first.t.transaction_id))
    && p.content.join("|") === first.content.join("|");
}

/** Text the database takes: one zero byte or half an emoji would make it refuse the whole batch. */
const cut = (s: string | null | undefined, max: number) =>
  Array.from((s ?? "").split("\0").join("").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")).slice(0, max).join("") || null;

/**
 * The bank's list (page by page) as rows for sync.store, each payment once. `upgrade`: the first full read after
 * 0.1.2, so each row also names the ids that version may have stored it under.
 */
export async function toTransactions(
  pages: EbTransaction[][], own: Owner, { upgrade = false, stats = newStats(), today = new Date().toISOString().slice(0, 10) } = {},
): Promise<SyncTransaction[]> {
  const all = pages.flatMap((page, n) => page.flatMap((t, i): Payment[] => {
    const state = t.transaction_amount && dateOf(t) ? paymentState(t, today) : null;
    if (!state) return [];
    const amount = num(t.transaction_amount.amount), currency = norm(t.transaction_amount.currency);
    // Banks turn their old payments in leva into euros: the id has to be the same before and after that.
    const [size, unit] = currency === "BGN" ? [Math.round((Math.abs(amount) / 1.95583) * 100) / 100, "EUR"] : [Math.abs(amount), currency];
    const facts = [dateOf(t).slice(0, 10), String(size), unit, amount < 0 ? "-" : "", flagOf(t)];
    const content = [...facts, norm(textOf(t)), norm(t.creditor?.name), norm(t.debtor?.name)];
    return [{ t, page: n, place: i, pending: state === "pending", reference: referenceOf(t), facts, content }];
  }));
  // Booked first: a pending twin gives way to them, and equal payments get their numbers in a fixed order.
  const list: Payment[] = [];
  const known = new Map<string, Payment[]>();
  for (const p of [...all.filter((x) => !x.pending), ...all.filter((x) => x.pending)]) {
    const same = [`r ${p.reference}`, `t ${p.t.transaction_id ?? ""}`].filter((k) => k.length > 2);
    if (same.some((k) => known.get(k)?.some((first) => isRepeat(p, first)))) continue;
    for (const k of same) known.set(k, known.get(k) ?? []).get(k)?.push(p);
    list.push(p);
  }
  const ids = await identify(list);
  const old = upgrade ? await idsOf012(list) : [];
  return list
    .map((p, i) => ({ p, id: ids[i].id, old: [...ids[i].others, ...(old[i] ?? [])] }))
    .sort((a, b) => a.p.page - b.p.page || a.p.place - b.p.place)
    .map(({ p: { t, pending }, id, old }) => {
      const way = direction(t, own, stats);
      const party = way === "out" ? t.creditor?.name : way === "in" ? t.debtor?.name : t.creditor?.name || t.debtor?.name;
      return {
        external_id: id,
        old_ids: [...new Set(old)].filter((x) => x !== id),
        booked_at: dateOf(t).slice(0, 10),
        amount: Math.abs(num(t.transaction_amount.amount)) * (way === "out" ? -1 : 1),
        direction_known: way !== null,
        currency: t.transaction_amount.currency,
        description: cut(textOf(t), 500),
        counterparty: cut(party, 200),
        is_pending: pending,
      };
    });
}
