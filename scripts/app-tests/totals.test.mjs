// Income and spending of the same days are the same wherever the app adds them up.
import { same } from "./harness.mjs";

const iso = (date) => date.toLocaleDateString("sv"); // 2026-03-31
const now = new Date();
const month = (back) => ({ from: iso(new Date(now.getFullYear(), now.getMonth() - back, 1)), to: iso(new Date(now.getFullYear(), now.getMonth() - back + 1, 0)) });
const daysAgo = (days) => iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));

function pages({ page, menu, settled }) {
  const main = page.getByRole("main");
  const open = async (name) => { await menu.getByRole("link", { name }).click(); await settled(); };
  return {
    open,
    /** On the dashboard its month, in the budget the chosen month, in the transactions the ones on the list. */
    async totals() {
      const [, income, expenses] = (await main.innerText()).match(/Income\s+(€[\d.,]+)(?:\s+Plan: \S+)?\s+Expenses\s+(€[\d.,]+)/) ?? [];
      return `${income} in, ${expenses} out`;
    },
    cashFlow: async () => (await main.getByRole("img", { name: /^Cash flow:/ }).getAttribute("aria-label")).replace("Cash flow: ", ""),
    period: async (name) => { await main.getByRole("combobox", { name: "Period", exact: true }).selectOption(name); await settled(); },
    async days({ from, to }) {
      await main.getByRole("combobox", { name: "Period", exact: true }).selectOption("Custom period");
      await main.getByLabel("From", { exact: true }).fill(from);
      await main.getByLabel("To", { exact: true }).fill(to);
      await settled();
    },
    earlier: async () => { await main.getByRole("button", { name: "Previous month" }).click(); await settled(); },
  };
}

/** Payments whose sum is known: a refund lowers the spending, a transfer is in neither, dollars count in euros. */
async function knownPayments(app) {
  const { finance, go } = app, { open, totals, cashFlow, period, days } = pages(app);
  const { id: euros } = await finance("accounts.add", { name: "Everyday", kind: "bank", currency: "EUR" });
  const { id: dollars } = await finance("accounts.add", { name: "Dollars", kind: "bank", currency: "USD" });
  const categories = (await finance("categories.list")).items; // the names are stored in Bulgarian
  for (const [description, amount, category, account_id = euros, booked_at = iso(now)] of [
    ["Salary", 2000, "Заплата", euros, month(0).from],
    ["To the savings account", -500, "Вътрешен превод", euros, month(0).from],
    ["Supermarket", -120.5, "Храна и супермаркет"],
    ["Returned to the supermarket", 20.5, "Храна и супермаркет"],
    ["Not in a category", -30, null],
    ["Lunch in New York", -11, "Ресторанти и кафе", dollars], // 1.10 dollars are a euro here
  ]) await finance("transactions.add", { account_id, amount, booked_at, description, category_id: categories.find((c) => c.name === category)?.id });

  const expected = "€2,000.00 in, €140.00 out";
  await go("/");
  await same("the dashboard's month", totals, expected);
  await period("90 days"); // no other month has a payment
  await same("the cash flow", cashFlow, expected);
  await open("Budget");
  await same("the budget", totals, expected);
  await open("Accounts & transactions");
  await days(month(0));
  await same("the transactions", totals, expected);
}

/** The demo data, and payments on the first day of every period and on the day before. */
async function demoData(app) {
  const { finance, go } = app, { open, totals, cashFlow, period, days, earlier } = pages(app);
  const account = (await finance("accounts.list")).items.find((a) => a.kind === "bank");
  for (const ago of [29, 30, 89, 90, 364, 365]) await finance("transactions.add", { account_id: account.id, amount: -ago, booked_at: daysAgo(ago), description: `${ago} days ago` });

  await go("/");
  const thisMonth = await totals(), flows = {};
  for (const name of ["30 days", "90 days", "1 year"]) { await period(name); flows[name] = await cashFlow(); }
  await open("Budget");
  await same("this month in the budget", totals, thisMonth);
  const months = [thisMonth];
  for (const back of [1, 2]) { await earlier(); months[back] = await totals(); }

  await open("Accounts & transactions");
  for (const [name, flow] of Object.entries(flows)) { await period(name); await same(`the transactions of "${name}"`, totals, flow); }
  for (const [back, budget] of months.entries()) { await days(month(back)); await same(`the transactions from ${month(back).from} to ${month(back).to}`, totals, budget); }
}

export default [
  ["payments with a known sum add up the same on every page", {}, knownPayments],
  ["the demo data adds up the same for every month and period", { data: "demo" }, demoData],
];
