// Income & expenses and Recurring investments: amounts in other currencies stay in their currency and aren't added up as euros.
import { activate, check, done } from "@/lib/test/setup";
import type { PlanItem, PlanSummary, RecurringInvestment } from "@/lib/finance-types";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import Plan from "@/pages/Plan";
import Recurring from "@/pages/Recurring";
import { pageHtml, pageText } from "./pages";

await activate("en");
const has = (text: string, ...parts: string[]) => parts.filter((p) => !text.includes(p));
const hasNot = (text: string, ...parts: string[]) => parts.filter((p) => text.includes(p));

// ---- What can be chosen
const offered = (value: string) => [...pageHtml(<CurrencySelect value={value} />, []).matchAll(/<option value="(\w+)"/g)].map((m) => m[1]);
check("the euro comes first, and leva aren't offered any more", offered("EUR")[0] === "EUR" && offered("EUR").includes("RON") && !offered("EUR").includes("BGN"), offered("EUR"));
check("a currency that isn't in the list still shows", offered("RSD")[0] === "RSD" && offered("RSD").length === offered("EUR").length + 1, offered("RSD"));

// ---- Income & expenses
const item = (id: number, name: string, amount: number, currency: string, monthly_eur: number | null): PlanItem =>
  ({ id, name, amount, currency, monthly_eur, frequency: "monthly", day_of_month: null, is_active: true, note: null }) as PlanItem;
const plan = (income: PlanItem[], investments = 0): PlanSummary => ({
  income, expenses: [],
  totals: { income_monthly_eur: 1000, expenses_monthly_eur: 0, investments_monthly_eur: investments, free_monthly_eur: 1000 - investments },
}) as PlanSummary;

const rated = pageText(<Plan />, [["plan.summary", plan([item(1, "Side job", 1100, "USD", 1000)])], ["categories.list", { items: [] }]]);
check("an amount in dollars is shown in dollars, with its euro value", has(rated, "$1,100.00 monthly", "€1,000.00").length === 0 && hasNot(rated, "€1,100.00").length === 0, rated);
const unrated = pageText(<Plan />, [["plan.summary", plan([item(1, "Salary", 1000, "EUR", 1000), item(2, "Rent from Belgrade", 50000, "RSD", null)])], ["categories.list", { items: [] }]]);
check("an amount without an exchange rate says so and isn't in the totals", has(unrated, "RSD 50,000.00 monthly", "no rate for RSD", "1 amount has no exchange rate and isn't counted").length === 0, unrated);

// ---- Recurring investments
const inv = (id: number, over: Partial<RecurringInvestment>): RecurringInvestment => ({
  id, name: `Investment ${id}`, platform: "Broker", amount: 200, quantity: null, currency: "EUR", asset_unit: null, estimated_amount: 200, day_of_month: 1,
  remind_days_before: 1, remind_countdown: false, is_active: true, note: null, asset_id: null, asset_symbol: null, asset_name: null, due_date: "2099-01-01",
  done_this_month: false, done_at: null, done_amount: null, done_quantity: null, done_from_document: false, history: [], total_invested: 0, total_quantity: null, ...over,
}) as RecurringInvestment;
const recurring = (items: RecurringInvestment[], monthly?: number) => pageText(<Recurring />, [
  ["recurring.list", { period: "2026-12", items }], ...(monthly === undefined ? [] : [["plan.summary", plan([], monthly)] as [string, unknown]]),
]);

const euros = recurring([inv(1, {}), inv(2, { amount: 100, estimated_amount: 100 })]);
check("only euros: the plan for the month is their sum", has(euros, "Planned for the month | €300.00").length === 0, euros);
const mixed = recurring([inv(1, {}), inv(2, { currency: "USD", total_invested: 600 })], 370);
check("dollars are converted, not added up as euros", has(mixed, "Planned for the month | €370.00 | €200.00 + $200.00").length === 0 && hasNot(mixed, "€400.00").length === 0, mixed);
check("what was invested so far stays in dollars", has(mixed, "Invested so far: $600.00").length === 0 && hasNot(mixed, "€600.00").length === 0, mixed);
const waiting = recurring([inv(1, {}), inv(2, { currency: "USD" })]);
check("no wrong total while the converted one loads", has(waiting, "Planned for the month | — | €200.00 + $200.00").length === 0, waiting);
const gold = recurring([inv(1, {}), inv(2, { amount: null, quantity: 1, asset_symbol: "XAU", asset_unit: "g", estimated_amount: null })]);
check("a quantity without a price is named, not counted as 0", has(gold, "€200.00 | 1 has no price yet and isn't counted").length === 0, gold);
const paused = recurring([inv(1, {}), inv(2, { currency: "USD", is_active: false })]);
check("a paused investment isn't part of the plan", has(paused, "Planned for the month | €200.00").length === 0 && hasNot(paused, " + $").length === 0, paused);

done();
