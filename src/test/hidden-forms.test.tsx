// While amounts are hidden, a form doesn't show the amounts that are in it, and what is left empty stays as it was.
import { QueryClient } from "@tanstack/react-query";
import { NumberInput } from "@/components/finance/NumberInput";
import { ImportReview } from "@/components/import/ImportReview";
import { Input } from "@/components/ui/input";
import type { Account } from "@/lib/finance-types";
import { t } from "@/i18n";
import { currentPeriod, setHideValues } from "@/lib/format";
import { getDraft, setDraft } from "@/lib/import-draft";
import type { Review } from "@/lib/import-review";
import { activate, check, done } from "@/lib/test/setup";
import Budget from "@/pages/Budget";
import Car from "@/pages/Car";
import Goals from "@/pages/Goals";
import Import from "@/pages/Import";
import Plan from "@/pages/Plan";
import Property from "@/pages/Property";
import Recurring from "@/pages/Recurring";
import { pageHtml } from "./pages";
import { type Element, named, run, serve } from "./run";

await activate("en");
type Form = ReturnType<typeof run>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const inputs = (form: Form) => form.all().filter((e) => e.type === NumberInput).map((e) => ({ id: e.props.id, input: run(e).find((x) => x.type === Input)!.props }));

// --- the field
{
  setHideValues(true);
  const props = { value: "100.00", onChange: (e: { target: { value: string } }) => { props.value = e.target.value; } };
  const field = run({ type: NumberInput, props });
  const input = () => { field.refresh(); return field.find((e) => e.type === Input)!.props; };
  const looks = () => [input().value, input().placeholder];
  const type = (value: string) => input().onChange({ target: { value } });
  check("a saved number is masked", same(looks(), ["", "****"]), looks());
  type("1");
  check("what is typed is shown", same(looks(), ["1", undefined]) && props.value === "1", looks());
  type("100.00");
  check("also when it is the same number", same(looks(), ["100.00", undefined]), looks());
  type("");
  check("empty again: unchanged", same(looks(), ["", "****"]) && props.value === "100.00", [looks(), props.value]);
  type("5");
  props.value = "";
  type("6");
  type("");
  check("a number the page took out doesn't come back", props.value === "", props.value);
  type("5");
  props.value = "70.00";
  check("another number in the same place, as in a list a row was removed from, is masked", same(looks(), ["", "****"]), looks());
  setHideValues(false);
  check("shown again when amounts are", input().value === "70.00", looks());
  setHideValues(true);
  const price = run({ type: NumberInput, props: { value: "95.10", isPublic: true, onChange: () => {} } });
  check("a market price isn't personal", price.find((e) => e.type === Input)!.props.value === "95.10");
}

// --- the forms
const AMOUNT = 1234.56, year = new Date().getFullYear();
const goal = { id: 1, name: "House", target_amount: AMOUNT, target_date: null, metric: "manual", manual_current: AMOUNT, current: 1 };
const rent = { id: 2, name: "Rent", amount: AMOUNT, currency: "BGN", frequency: "monthly", day_of_month: 1, category_id: null, is_active: true, note: null };
const fund = { id: 3, name: "Fund", platform: "Broker", amount: AMOUNT, currency: "BGN", quantity: null, asset_id: null, day_of_month: 1, remind_days_before: 1, is_active: true, note: null, due_date: "2026-12-01", history: [], done_this_month: false };
const gold = { ...fund, id: 4, name: "Gold", amount: null, quantity: AMOUNT, asset_id: 9, estimated_amount: AMOUNT, currency: "EUR" };
const food = { id: 5, name: "Food", kind: "expense", budget_eur: AMOUNT, spent_eur: 1, count: 1 };
const item = { id: 6, name: "Mine", is_active: true, is_default: true, monthly_budget: AMOUNT, currency: "EUR", usage: "home" };
const cost = { id: 7, kind: "other", spent_at: "2026-12-01", amount: AMOUNT, currency: "EUR", odometer: null, note: null, transaction_id: null };
const reminder = { id: 8, kind: "tax", title: "Tax", due_date: "2026-12-30", every_months: 12, remind_days_before: 7, amount: AMOUNT };

const calls = serve(new Proxy({}, { has: () => true, get: () => new Error("no_answer") }));
const page = (type: unknown, ...answers: [method: string, data: unknown, params?: object][]) => {
  const client = new QueryClient();
  for (const [method, data, params = {}] of answers) client.setQueryData(["finance", 1, method, params], data);
  return run({ type, props: {} }, client);
};
const child = (parent: Form, name: string, nth = 0) => run(parent.all().filter((e) => e.type === named(parent.all(), name).type)[nth], parent.client);
const press = (form: Form, label: string) => form.find((e) => e.props["aria-label"] === label || (!!e.props.onClick && [e.props.children].flat(9).includes(label)))!.props.onClick();

const goals = page(Goals, ["goals.list", { items: [goal] }]);
press(goals, t("plan.editItem", { name: "House" }));
const plan = page(Plan, ["plan.summary", { income: [], expenses: [rent], totals: {} }], ["categories.list", { items: [] }]);
plan.all().filter((e) => "onEdit" in e.props)[1].props.onEdit(rent);
const recurring = page(Recurring, ["recurring.list", { items: [fund, gold], period: currentPeriod() }]);
const [fundCard, goldCard] = [0, 1].map((n) => child(recurring, "RecurringCard", n));
const edit = (card: Form) => { press(card, t("plan.editItem", { name: card === fundCard ? "Fund" : "Gold" })); return child(recurring, "RecurringDialog"); };
press(goldCard, t("recurring.markDone"));
const month = currentPeriod();
const limits = child(page(Budget, ["budget.month", { period: month, categories: [food], totals: {}, unvalued: [], daily: [], last_months: [] }, { month }]), "BudgetBody");
const limit = child(child(limits, "BudgetGroup"), "BudgetRow");
limit.find((e) => e.type === "button")!.props.onClick();
const tracker = (type: unknown, method: string) => { const p = page(type, [method, { items: [item] }]); return run(p.all()[0], p.client); };
const cars = tracker(Car, "vehicles.list"), homes = tracker(Property, "properties.list");
for (const x of [cars, homes]) named(x.all(), "ItemOverview").props.onEditItem();
cars.client.setQueryData(["finance", 1, "vehicles.overview", { vehicle_id: 6, year }], { item, costs: [cost], reminders: [reminder], months: [], by_kind: [], years: [year] });
const overview = child(cars, "ItemOverview");
named(cars.all(), "ItemOverview").props.onEditCost(cost);
named(overview.all(), "RemindersPanel").props.onEdit(reminder);

const forms: [name: string, form: Form, saved: (p: Element["props"]) => unknown[]][] = [
  ["a goal", child(goals, "GoalDialog"), (p) => [p.target_amount, p.manual_current]],
  ["an expense of the plan", child(plan, "ItemDialog"), (p) => [p.amount, p.currency]],
  ["a recurring investment", edit(fundCard), (p) => [p.amount, p.currency]],
  ["one by quantity", edit(goldCard), (p) => [p.quantity]],
  ["what was paid for it", child(goldCard, "PaidDialog"), (p) => [p.amount]],
  ["a limit of the budget", limit, (p) => [p.monthly_budget]],
  ["a car", child(cars, "CarDialog"), (p) => [p.monthly_budget]],
  ["a home", child(homes, "PropertyDialog"), (p) => [p.monthly_budget]],
  ["a cost", child(cars, "CostDialog"), (p) => [p.amount]],
  ["a reminder", child(overview, "ReminderDialog"), (p) => [p.amount]],
];
for (const [name, form, saved] of forms) {
  const looks = inputs(form).map((x) => [x.input.value, x.input.placeholder]);
  check(`${name}: the amounts are masked`, looks.length > 0 && looks.every((x) => same(x, ["", "****"])), looks);
  const shown = form.all().filter((e) => e.type !== NumberInput).flatMap((e) => Object.values(e.props)).filter((v) => typeof v === "string" && /1.?234[.,]56/.test(v));
  check(`${name}: and stand nowhere else`, !shown.length, shown);
  calls.length = 0;
  form.find((e) => e.type === "form")!.props.onSubmit({ preventDefault: () => {} });
  await new Promise((r) => setTimeout(r, 5));
  const sent = calls[0] ? saved(calls[0].params) : [];
  check(`${name}: saving changes none of them`, sent.length > 0 && sent.every((v) => v === AMOUNT || v === "BGN"), calls);
}

// 1,234.56 in leva must not become 1,234.56 in euros because nobody could see the number.
for (const [name, form, id] of [["an expense of the plan", child(plan, "ItemDialog"), "pl"], ["a recurring investment", edit(fundCard), "ri"]] as const) {
  const currency = (value: string) => form.find((e) => e.props.id === `${id}-cur` && "value" in e.props)!.props.onChange({ target: { value } });
  const amount = () => run(form.find((e) => e.type === NumberInput)!).find((e) => e.type === Input)!.props;
  const type = (value: string) => form.find((e) => e.type === NumberInput)!.props.onChange({ target: { value } });
  const error = () => form.find((e) => e.props.id === `${id}-amount` && "error" in e.props)!.props.error;
  const submit = async () => { calls.length = 0; form.find((e) => e.type === "form")!.props.onSubmit({ preventDefault: () => {} }); await new Promise((r) => setTimeout(r, 5)); return calls.map((c) => [c.params.amount, c.params.currency]); };
  currency("EUR");
  check(`${name} in another currency: its hidden amount has to be typed again`, amount().placeholder !== "****" && error() === "Enter the amount in the new currency" && same(await submit(), []), [amount().placeholder, error()]);
  currency("BGN");
  check(`${name} back in its own: as it was`, amount().placeholder === "****" && !error() && same(await submit(), [[AMOUNT, "BGN"]]), [amount().placeholder, error()]);
  currency("EUR");
  type("631.22");
  check(`${name}: the typed amount is saved`, !error() && same(await submit(), [[631.22, "EUR"]]), calls);
}

{
  const form = edit(goldCard), asset = (value: string) => form.find((e) => e.props.id === "ri-asset" && "value" in e.props)!.props.onChange({ target: { value } });
  const quantity = () => [form.find((e) => e.type === NumberInput)!.props.value, form.find((e) => e.props.id === "ri-qty" && "label" in e.props)!.props.error];
  asset("10");
  check("nor so many grams of gold as many bitcoins", same(quantity(), ["", "Fill this in"]), quantity());
  asset("9");
  check("the asset it was: the quantity it was", same(quantity(), ["1234.56", undefined]), quantity());
}

// --- a file under review
const stored: Record<string, string> = {};
(globalThis as Record<string, unknown>).localStorage = { getItem: (k: string) => stored[k] ?? null };
const accounts = [{ id: 1, name: "Current", platform: "Postbank", provider: "import", kind: "bank", currency: "EUR", iban: null, balance: 10 }] as Account[];
const base = { sources: [{ sha256: "1", name: "a.pdf", rows: 1 }], note: null, warnings: [], failed: [], iban: null, period: null, currency: "EUR", pickedByIban: false, amountsIn: null, closing: null, closingDate: null, keepMissing: false, problem: null };
const reviews: [name: string, review: Partial<Review>, isPublic: number][] = [
  ["a statement", { kind: "transactions", rows: [{ date: "2026-12-10", amount: AMOUNT, description: "Salary" }], closing: AMOUNT, closingDate: "2026-12-10" }, 0],
  ["a purchase", { kind: "purchases", rows: [{ date: "2026-12-10", symbol: "XAU", asset_class: "gold", quantity: AMOUNT, total: AMOUNT, currency: "EUR", ref: null }] }, 0],
  ["a position", { kind: "holdings", rows: [{ symbol: "VWCE", name: null, asset_class: "etf", quantity: AMOUNT, avg_cost: AMOUNT, price: AMOUNT, currency: "EUR" }] }, 1],
] as never;
const numbers = (hidden: boolean) => {
  stored["kontomate-hide-values"] = hidden ? "1" : "0"; // as src/lib/privacy.tsx
  return (pageHtml(<Import />, [["accounts.list", { items: accounts }]], "/import").match(/1,?234\.56/g) ?? []).length;
};
for (const [name, review, isPublic] of reviews) {
  setDraft({ kind: review.kind, account: "1", platform: "Broker", review: { ...base, ...review } as Review });
  const hidden = numbers(true), shown = numbers(false);
  check(`${name} under review: ${isPublic ? "only the market price is" : "no amount is"} shown`, hidden === isPublic && shown > 1, { hidden, shown });
}

// An amount the file has as a text ("12.5") becomes a number when its field is left, also when nobody saw or changed it.
const row = { date: "2026-12-10", amount: "12.5", description: "Salary" };
setDraft({ kind: "transactions", review: { ...base, kind: "transactions", rows: [row, { ...row, amount: 7 }] } as unknown as Review });
const rows = () => getDraft().review!.rows as { amount: unknown }[];
const line = () => run(named(run({ type: ImportReview, props: { flow: { accounts }, onCancel: () => {} } }).all(), "TxReview")).find((e) => e.props.r === rows()[0])!;
setHideValues(true);
const cell = run(named(run(line()).all(), "NumberCell")), field = cell.find((e) => e.type === NumberInput)!;
field.props.onBlur({ target: { value: run(field).find((e) => e.type === Input)!.props.value } });
check("leaving a masked field doesn't empty it", rows()[0].amount === 12.5, rows());
const [hidden, shown] = [true, false].map((hide) => { setHideValues(hide); return line().props; });
check("the rows are drawn again when amounts are hidden or shown", !same(hidden, shown));

done();
