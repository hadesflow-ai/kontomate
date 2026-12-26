// The questions about an account (src/components/finance/AccountCard.tsx) while their dialog closes.
import { AccountCard } from "@/components/finance/AccountCard";
import { t } from "@/i18n";
import type { Account } from "@/lib/finance-types";
import { activate, check, done } from "@/lib/test/setup";
import { type Element, named, run } from "./run";

await activate("en");

const bank = { id: 1, name: "Visa", platform: "Postbank", provider: "import", kind: "bank", currency: "EUR", balance: 80, balance_currency: "EUR", balance_eur: 80, anchor_amount: 100, anchor_date: "2026-12-10", balance_editable: true } as unknown as Account;
const card = { ...bank, kind: "credit_card", balance: -120, balance_eur: -120, anchor_amount: -100 } as Account;

/** The question about the kind as a dialog would get it for this account. */
const kindQuestion = (account: Account): Element => {
  const dialog = named(run({ type: AccountCard, props: { account, all: [account], onShow: () => {} } }).all(), "KindDialog");
  return named(run({ type: dialog.type, props: { ...dialog.props, open: true } }).all(), "Ask");
};
const asked = kindQuestion(bank), opposite = kindQuestion(card);
const dialog = { type: asked.type, props: { ...asked.props } };
const ask = run(dialog), title = () => named(ask.all(), "Answer").props.title;
check("it asks whether the account is a credit card", title() === t("accounts.cardTitle", { name: "Visa" }), title());

// After a "yes" the account is a credit card before the dialog has faded out.
Object.assign(dialog.props, opposite.props, { open: false });
ask.refresh();
check("closing, it doesn't turn into the opposite question", title() === t("accounts.cardTitle", { name: "Visa" }), title());

dialog.props.open = true;
ask.refresh();
check("opened again, it asks about the account as it is now", title() === t("accounts.bankTitle", { name: "Visa" }), title());

done();
