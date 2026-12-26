// A save that fails while its form is open is said there, and not once more in the corner (src/lib/query-client.ts).
import { AiPanel } from "@/components/AiSettings";
import { AccountCard } from "@/components/finance/AccountCard";
import { TransactionDialog } from "@/components/finance/TransactionDialog";
import { toastCount } from "@/hooks/use-toast";
import { t } from "@/i18n";
import type { Account, Transaction } from "@/lib/finance-types";
import { createQueryClient } from "@/lib/query-client";
import { activate, check, done } from "@/lib/test/setup";
import { type Element, named, run, serve, words } from "./run";

await activate("en");
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const refused = new Error("account_not_found"), said = t("error.account_not_found");
serve({
  "accounts.set_balance": refused, "accounts.update": refused, "transactions.update": refused, "transactions.delete": refused, "usage.set_limits": refused,
});

const corner: string[] = [];
const client = createQueryClient({ show: (e) => corner.push(e.message), latest: toastCount });
const open = (element: Element) => run(element, client);
const event = { preventDefault: () => {} };
/** What a form says after a refused save, and what the corner says. */
async function failed(name: string, form: ReturnType<typeof run>, press: () => void) {
  const before = toastCount();
  form.all();
  corner.length = 0;
  press();
  const messages = () => form.all().filter((e) => e.props.role === "alert" || e.props.tone === "error").map(words);
  for (let i = 0; i < 100 && !messages().length; i++) await wait();
  await wait();
  const shown = messages();
  check(`${name}: said once, in the form`, shown.join() === said && !corner.length && toastCount() === before, { shown, corner });
}

const account = { id: 1, name: "Visa", platform: "Postbank", provider: "import", kind: "credit_card", currency: "EUR", balance: 100, balance_currency: "EUR", balance_eur: 100, anchor_amount: 100, anchor_date: "2026-12-10", balance_editable: true } as unknown as Account;
const card = open({ type: AccountCard, props: { account, all: [account], onShow: () => {} } });
card.find((e) => words(e) === t("accounts.setOwed"))!.props.onClick();
const balance = open(named(card.all(), "BalanceForm"));
await failed("a balance", balance, () => balance.find((e) => e.type === "form")!.props.onSubmit(event));

const ask = open(named(run(named(card.all(), "Ask")).all(), "Answer"));
await failed("a question about the account", ask, () => ask.find((e) => words(e) === t("accounts.oweConfirm"))!.props.onClick());

const tx = { id: 9, account_id: 1, booked_at: "2026-12-10", amount: -45.2, currency: "EUR", description: "LIDL", counterparty: null, category_id: null, note: null, platform: "Postbank", account_name: "Visa", provider: "import" } as Transaction;
const form = open(named(run({ type: TransactionDialog, props: { open: true, tx, accounts: [account], categories: [], onOpenChange: () => {} } }).all(), "TransactionForm"));
form.find((e) => e.props.id === "tx-note" && "onChange" in e.props)!.props.onChange({ target: { value: "half" } });
await failed("a transaction", form, () => form.find((e) => e.type === "form")!.props.onSubmit(event));
await failed("deleting it", form, () => form.find((e) => "onConfirm" in e.props)!.props.onConfirm());

client.setQueryData(["ai-status"], { configured: true, provider: "openrouter", base_url: "", model: "anthropic/claude-haiku-5.5", key_hint: "1234", secure_storage: true });
client.setQueryData(["finance", 1, "usage.status", {}], { kinds: [{ kind: "import", used: 1, limit: 30, default: 30, lifted_today: false }] });
const limits = open(named(open({ type: AiPanel, props: {} }).all(), "AiLimits"));
await failed("the daily AI limits", limits, () => limits.find((e) => e.type === "form")!.props.onSubmit(event));

done();
