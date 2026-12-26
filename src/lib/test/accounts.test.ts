/** Accounts: what a new one sends, which ones can be merged, what a total leaves out. Run: npm run test:ui-lib accounts */
import type { Account } from "@/lib/finance-types";
import { activate, check, done } from "./setup";
import { asksOwed, bankAccounts, cashTotal, canSwitchToEuro, emptyAccount, mergeTargets, newAccountErrors, newAccountCall, suggestedTarget } from "@/lib/accounts";

await activate("en");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const account = (id: number, more: Partial<Account> = {}) =>
  ({ id, name: `Account ${id}`, platform: "Bank", kind: "bank", currency: "EUR", provider: "import", connection_status: "active", is_hidden: false, balance: 10, balance_eur: 10, same_as: null, ...more }) as Account;

{ // merging
  const connected = account(1, { provider: "enable_banking" });
  const statement = account(2, { same_as: 1 }), other = account(3), lev = account(4, { currency: "BGN" });
  const all = [connected, statement, other, lev, account(5, { is_hidden: true }), account(6, { kind: "broker", provider: "ibkr" }), account(7, { kind: "manual", provider: "manual" }), account(8, { provider: "enable_banking", connection_status: "revoked" })];
  const ids = (a: Account) => mergeTargets(a, all).map((x) => x.id);
  check("into an imported or a connected bank account of the same currency", same(ids(statement), [1, 3]), ids(statement));
  check("the account it also is, is suggested", suggestedTarget(statement, mergeTargets(statement, all)) === "1");
  check("with several to choose from, none is chosen for the user", suggestedTarget(other, mergeTargets(other, all)) === "", suggestedTarget(other, mergeTargets(other, all)));
  check("the only one is", suggestedTarget(other, [statement]) === "2");
  check("leva have nothing to merge with", same(ids(lev), []));
}
{ // is it a debt?
  check("a balance above zero on a statement's account needs the question", asksOwed(account(1, { anchor_amount: 450 })));
  check("a minus, no balance or a connected account doesn't",
    !asksOwed(account(1, { anchor_amount: -320 })) && !asksOwed(account(1)) && !asksOwed(account(1, { anchor_amount: 450, provider: "enable_banking" })));
  check("only leva typed in or imported can become euro", canSwitchToEuro(account(1, { currency: "BGN" })) && canSwitchToEuro(account(1, { currency: "BGN", provider: "manual", kind: "manual" }))
    && !canSwitchToEuro(account(1)) && !canSwitchToEuro(account(1, { currency: "BGN", provider: "enable_banking" })));
}
{ // the total
  const total = cashTotal([account(1, { balance_eur: 100 }), account(2, { balance_eur: -30 }), account(3, { balance: 500, balance_eur: null }), account(4, { balance: null, balance_eur: null })]);
  check("a balance without a rate is named, not counted as 0", total.eur === 70 && same(total.unvalued.map((a) => a.id), [3]), total);
  check("cash alone is no bank account", bankAccounts([account(1, { kind: "manual", provider: "manual" })]).length === 0 && bankAccounts([account(1), account(2, { kind: "credit_card" })]).length === 2);
}
{ // a new account
  const form = { ...emptyAccount("bank"), name: " Savings ", balance: "1,250.5" };
  check("a bank account", same(newAccountCall(form), ["accounts.add", { name: "Savings", bank: undefined, kind: "bank", currency: "EUR", balance: 1250.5 }]), newAccountCall(form));
  check("the balance can wait", same(newAccountCall({ ...form, bank: "DSK", balance: "" }), ["accounts.add", { name: "Savings", bank: "DSK", kind: "bank", currency: "EUR", balance: undefined }]));
  check("an overdraft is fine, a word isn't", !newAccountErrors({ ...form, balance: "-20" }).balance && !!newAccountErrors({ ...form, balance: "a lot" }).balance);
  check("a card: what is owed, without a minus", !!newAccountErrors({ ...form, kind: "credit_card", balance: "-20" }).balance && !newAccountErrors({ ...form, kind: "credit_card", balance: "320" }).balance);
  check("a name is needed", !!newAccountErrors({ ...form, name: " " }).name);
  const cash = { ...emptyAccount("cash"), balance: "180" };
  check("cash is the one cash account's balance", same(newAccountCall(cash, account(9, { kind: "manual", provider: "manual" })), ["accounts.set_balance", { id: 9, amount: 180 }]), newAccountCall(cash, account(9)));
  check("which needs an amount, but no name", !!newAccountErrors({ ...cash, balance: "" }).balance && !newAccountErrors(cash).name);
}
done();
