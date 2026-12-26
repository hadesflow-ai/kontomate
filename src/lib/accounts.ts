import type { Account } from "@/lib/finance-types";
import { t } from "@/i18n";
import { formatDate, formatMoney } from "@/lib/format";
import { amountError, typedNumber } from "@/lib/validate";

/** What the pages do with accounts, without the drawing. Numbers may arrive as strings. */
const isBank = (a: Account) => a.kind === "bank" || a.kind === "credit_card";

/** Accounts the user could have added or connected; cash is always there. */
export const bankAccounts = (all: Account[]) => all.filter((a) => a.kind !== "manual");

/** The money on these accounts in euro. A balance in a currency without a rate is named, not counted as 0. */
export function cashTotal(all: Account[]): { eur: number; unvalued: Account[] } {
  return {
    eur: all.reduce((sum, a) => sum + Number(a.balance_eur ?? 0), 0),
    unvalued: all.filter((a) => a.balance !== null && a.balance_eur === null),
  };
}

/** An imported account can go into another one, or into the connected one it also is, of the same currency (accounts.merge). */
export const mergeTargets = (a: Account, all: Account[]) => all.filter((o) => o.id !== a.id && isBank(o) && !o.is_hidden && o.currency === a.currency
  && (o.provider === "import" || (o.provider === "enable_banking" && o.connection_status !== "revoked")));

/** Chosen for the user only when there is no doubt: the same account at the bank, or the only one. */
export const suggestedTarget = (a: Account, targets: Account[]) =>
  String((targets.find((o) => o.id === a.same_as) ?? (targets.length === 1 ? targets[0] : undefined))?.id ?? "");

/**
 * On a card, a known balance above zero (typed in, or a statement's) could be a debt read with the wrong sign or money
 * paid in advance: only the user knows. The server turns that balance around (accounts.update owed), not today's.
 */
const mayBeOwed = (a: Account) => a.provider === "import" && Number(a.anchor_amount ?? 0) > 0;
/** Asked when a bank account is marked as a credit card. */
export const asksOwed = (a: Account) => a.kind === "bank" && mayBeOwed(a);
/** Whether a card's menu offers to make it a debt. */
export const canBeOwed = (a: Account) => a.kind === "credit_card" && mayBeOwed(a);
/** The balance those questions are about, and its day. */
export const knownBalance = (a: Account) => ({ amount: formatMoney(a.anchor_amount, a.currency), date: formatDate(a.anchor_date) });

/** A card whose balance today is above zero. */
export const isPaidAhead = (a: Account) => a.kind === "credit_card" && Number(a.balance ?? 0) > 0;

export const canSwitchToEuro = (a: Account) => a.currency === "BGN" && (a.provider === "import" || a.provider === "manual");

export type NewAccountKind = "bank" | "credit_card" | "cash";
export interface NewAccount { kind: NewAccountKind; name: string; bank: string; currency: string; balance: string }
export const emptyAccount = (kind: NewAccountKind): NewAccount => ({ kind, name: "", bank: "", currency: "EUR", balance: "" });

/** A card's balance is what is owed, typed without a minus. */
export function newAccountErrors(f: NewAccount): { name?: string; balance?: string } {
  return {
    name: f.kind !== "cash" && !f.name.trim() ? t("common.fillIn") : undefined,
    balance: amountError(f.balance, { negative: f.kind === "bank" }) ?? (f.kind === "cash" && !f.balance.trim() ? t("common.fillIn") : undefined),
  };
}

/** The API call for a new account. Cash: there is one cash account from the start, so its balance is set. */
export function newAccountCall(f: NewAccount, cash?: Account): [method: string, params: Record<string, unknown>] {
  const balance = typedNumber(f.balance) ?? undefined;
  if (f.kind === "cash") return ["accounts.set_balance", { id: cash?.id, amount: balance }];
  return ["accounts.add", { name: f.name.trim(), bank: f.bank.trim() || undefined, kind: f.kind, currency: f.currency, balance }];
}
