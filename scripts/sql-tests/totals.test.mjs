// The same month must give the same income and spending wherever it is shown.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

at("2026-12-20T12:00:00Z");
const db = await openTestDb();
await db.finance("settings.set", { key: "language", value: "en" }); // the first call also creates the default categories
await db.finance("settings.set", { key: "insights_enabled", value: true });
await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { USD: 1.1 }, prices: [] })]);

const { items: cats } = await db.finance("categories.list");
const cat = (name) => cats.find((c) => c.name === name).id;
const [salary, groceries, shopping, restaurants, travel, fees, ownTransfer, invested] =
  ["Заплата", "Храна и супермаркет", "Пазаруване", "Ресторанти и кафе", "Пътувания", "Такси и комисионни", "Вътрешен превод", "Инвестиции"].map(cat);

const connection = (await db.one("INSERT INTO connections (provider, external_id, name) VALUES ('import', 'bank', 'Bank') RETURNING id::int")).id;
const account = async (name, kind) =>
  (await db.one("INSERT INTO accounts (connection_id, external_id, name, kind, currency) VALUES ($1, $2, $2, $3, 'EUR') RETURNING id::int", [connection, name, kind])).id;
const [bank, card] = [await account("Main", "bank"), await account("Card", "credit_card")];

let n = 0;
const add = async (account_id, booked_at, amount, who, category_id = null, { currency = "EUR", pending = false, peer = null, unknown = false } = {}) =>
  (await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, counterparty, description, category_id, category_source, is_pending, transfer_peer_id, direction_unknown)
    VALUES ($1, $2, $3, $4, $5, $6::text, $6::text, $7::bigint, CASE WHEN $7::bigint IS NULL THEN NULL ELSE 'user' END, $8, $9, $10) RETURNING id::int`,
  [account_id, `t-${++n}`, booked_at, amount, currency, who, category_id, pending, peer, unknown])).id;

// Three ordinary months: 2000 in, 1800 out.
for (const m of ["2026-09", "2026-10", "2026-11"]) {
  await add(bank, `${m}-01`, 2000, "Employer", salary);
  await add(bank, `${m}-04`, -1700, "Market", groceries);
  await add(card, `${m}-05`, -100, "Shop", shopping);
}

// December: salary, a returned jacket, a card paid from the bank, dollars, money sent to a broker, rows without a
// category, a refunded fee and a payment that is still pending.
await add(bank, "2026-12-01", 2000, "Employer", salary);
await add(bank, "2026-12-03", -600, "Market", groceries);
await add(card, "2026-12-05", -400, "Shop", shopping);
await add(card, "2026-12-12", 400, "Shop", shopping);
await add(card, "2026-12-08", -50, "Bistro", restaurants);
await add(card, "2026-12-10", -110, "Hotel", travel, { currency: "USD" });
const paid = await add(bank, "2026-12-15", -450, "Card payment", ownTransfer);
await add(card, "2026-12-15", 450, "Card payment", ownTransfer, { peer: paid });
await add(bank, "2026-12-16", -300, "Broker", invested);
await add(bank, "2026-12-17", -20, "Kiosk");
await add(bank, "2026-12-18", 30, "Neighbour");
await add(bank, "2026-12-13", -10, "Bank fee", fees);
await add(bank, "2026-12-14", 10, "Bank fee", fees);
await add(bank, "2026-12-19", -99, "Market", groceries, { pending: true });
// The bank didn't say whether these came in or went out: in no total until the user does.
const asked = await add(bank, "2026-12-09", 999, "Payment 77", null, { unknown: true });
await add(bank, "2026-12-09", 500, "Market", groceries, { unknown: true });

const income = 2030; // 2000 + 30
const spending = 770; // 600 + 0 (jacket) + 50 + 100 (110 USD) + 0 (fee) + 20
const both = [income, spending];
const sum = (rows, key) => Math.round(rows.reduce((s, r) => s + Number(r[key]), 0) * 100) / 100;
const of = (rows, kind) => rows.filter((r) => r.kind === kind);

const month = (await db.finance("dashboard.overview")).month;
check("dashboard", [month.income_eur, month.expenses_eur], both);

const list = await db.finance("transactions.list", { from: "2026-12-01", to: "2026-12-31" });
check("transaction list", [list.in_eur, list.out_eur], both);

const flow = await db.finance("dashboard.cashflow", { days: 30 });
check("cash-flow chart", [flow.income_eur, flow.expenses_eur, flow.net_eur], [...both, income - spending]);
check("cash-flow chart: its bars", [sum(flow.income, "eur"), sum(flow.expenses, "eur")], both);

const budget = await db.finance("budget.month", { month: "2026-12" });
check("budget", [budget.totals.income_eur, budget.totals.expenses_eur], both);
check("budget: its categories", sum(of(budget.categories, "expense"), "spent_eur") + Number(budget.totals.uncategorized_eur), spending);
check("budget: returned goods leave the category at 0", budget.categories.find((c) => c.id === shopping).spent_eur, 0);
check("budget: the calendar", sum(budget.daily, "spent"), spending);
check("budget: the day of the refund", budget.daily.find((d) => d.date === "2026-12-12")?.spent, -400);
const last = budget.last_months[budget.last_months.length - 1];
check("budget: the last months", [last.period, last.income_eur, last.expenses_eur], ["2026-12", ...both]);

const year = await db.finance("budget.daily", { year: 2026 });
check("the year's calendar", sum(year.days.filter((d) => d.date >= "2026-12-01"), "spent"), spending);

const listed = (await db.finance("categories.list", { month: "2026-12" })).items;
check("category list", [sum(of(listed, "income"), "month_total_eur") + 30, sum(of(listed, "expense"), "month_total_eur") + 20], both);
check("category list: a linked transfer cancels out", listed.find((c) => c.id === ownTransfer).month_total_eur, 0);

const stats = (await db.one("SELECT api.job_monthly_stats('2026-12', 1) AS r")).r;
check("monthly report", [stats.cashflow.income_eur, stats.cashflow.expenses_eur], both);
check("monthly report: categories", sum(of(stats.by_category, "expense"), "spent_eur") + 20, spending);
check("monthly report: shops and payees", stats.top_merchants.map((m) => [m.name, m.spent_eur]), [["Market", 600], ["Hotel", 100], ["Bistro", 50], ["Kiosk", 20]]);
const text = (await db.one("SELECT api.demo_report($1::jsonb) AS r", [JSON.stringify(stats)])).r;
check("the written report", ["€2,030.00", "€770.00"].every((a) => text.includes(a)), true);

// Alerts: the limit on shopping holds (the jacket went back), the one on groceries doesn't.
await db.finance("categories.upsert", { id: shopping, monthly_budget: 100 });
await db.finance("categories.upsert", { id: groceries, monthly_budget: 500 });
for (const id of [shopping, groceries]) await db.finance("alerts.upsert", { kind: "budget_exceeded", category_id: id, threshold: 100 });
const alerts = (await db.one("SELECT api.job_alerts() AS r")).r;
const bodies = (kind) => alerts.filter((a) => a.kind === kind).map((a) => `${a.title} ${a.body}`);
check("budget alerts: groceries only", bodies("budget").filter((b) => b.includes("Budget “")).map((b) => b.replace(/^.*“(.*)”.*Spent (\S+) of (\S+) .*$/, "$1 $2 $3")), ["Groceries €600.00 €500.00"]);
check("no insight about shopping: the jacket went back", bodies("insight").filter((b) => b.includes("Shopping")), []);

// The next month opens with a refund only: the category is below zero, never "spent".
await add(card, "2027-01-03", 50, "Shop", shopping);
await add(bank, "2026-12-29", -5, "Broker", invested); // last month counts once its last days are in the data
at("2027-01-05T12:00:00Z");
const january = await db.finance("budget.month", { month: "2027-01" });
check("a month with a refund only: budget", [january.totals.expenses_eur, january.categories.find((c) => c.id === shopping).spent_eur], [-50, -50]);
check("a month with a refund only: category list", (await db.finance("categories.list")).items.find((c) => c.id === shopping).month_total_eur, -50);
const insights = (await db.one("SELECT api.job_alerts() AS r")).r.filter((a) => a.kind === "insight").map((a) => a.title);
check("insight: 62% of December's income was kept, and the refunded fee cost nothing", insights, ["You kept 62% of your income in 12/2026"]);
const refunded = await db.finance("dashboard.cashflow", { days: 30 }); // 7 December to 5 January: the jacket and shopping's refund came back
check("cash-flow chart: refunds beyond a category's spending keep the bars and the total together",
  [refunded.refunds_eur, Math.round((sum(refunded.expenses, "eur") - refunded.refunds_eur) * 100) / 100], [450, refunded.expenses_eur]);

await db.finance("transactions.update", { id: asked, amount: -999 });
const answered = await db.finance("transactions.list", { from: "2026-12-01", to: "2026-12-31" });
check("a payment counts as soon as its direction is known", [answered.in_eur, answered.out_eur], [income, spending + 999]);

finish("totals");
