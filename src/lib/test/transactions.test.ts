/** The transactions list's filters and what the form sends. Run: npm run test:ui-lib transactions */
import type { Category, Transaction } from "@/lib/finance-types";
import { daysAgo, setHideValues, todayIso } from "@/lib/format";
import { activate, check, done } from "./setup";
import {
  activeFilters, changed, changeFilters, filterQuery, formErrors, formOf, kindOf, listParams, newForm, newTransaction, NO_FILTERS, readFilters, turn,
} from "@/lib/transactions";

await activate("en");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const read = (query: string) => readFilters(new URLSearchParams(query));

// --- which transactions are listed ---------------------------------------------------------------------------------
{
  const month = listParams(read(""), "");
  check("the list opens on the last 30 days", month.from === daysAgo(30), month);
  check("a payment the bank dates tomorrow is in it", month.to > daysAgo(-1), month);
  const all = listParams(read("period=all"), "");
  check("All reaches rows of any year", all.from <= "1900-01-01" && all.to > "2100-01-01", all);
  const own = listParams(read("account=7&from=2024-02-01&to=2024-02-29"), " lidl ");
  check("a link opens an account and a range of days",
    same(own, { from: "2024-02-01", to: "2024-02-29", account_id: "7", category_id: undefined, direction: undefined, q: "lidl" }), own);
  check("only one end: up to today, or from the start", same([read("from=2024-02-01").to, read("to=2024-02-01").from], [todayIso(), "1900-01-01"]));
  check("open questions are looked for in all years", read("direction=unknown").period === "all" && read("direction=unknown&period=30").period === "30");
  check("what isn't a filter is left out", same(read("account=x%27&from=2024-13-45&to=&category=1;2&direction=sideways&period=9"), NO_FILTERS), read("account=x%27&from=2024-13-45"));
  for (const query of ["", "period=all", "period=365&account=3", "account=3&category=none&direction=out&from=2024-01-01&to=2024-01-31", "direction=unknown", "direction=unknown&period=90"])
    check(`"${query}" survives the address`, same(readFilters(filterQuery(read(query))), read(query)), filterQuery(read(query)).toString());
  const range = changeFilters(read("period=90"), { period: "custom" });
  check("a range of one's own starts from what is shown", same([range.from, range.to], [daysAgo(90), todayIso()]), range);
  check("and ends when another period is chosen", same(changeFilters(range, { period: "30" }), NO_FILTERS));
  check("leaving the open questions returns to the usual period", same(changeFilters(read("direction=unknown"), { direction: "" }), NO_FILTERS));
  check("the button on a phone counts the filters in use", activeFilters(read("")) === 0 && activeFilters(read("account=3&direction=in&period=all")) === 3);
}

// --- the form ------------------------------------------------------------------------------------------------------
const cat = (id: number, kind: Category["kind"]) => ({ id, kind }) as Category;
const categories = [cat(1, "expense"), cat(2, "income"), cat(3, "transfer")];
{
  const form = { ...newForm("5", "2026-01-10"), amount: "1,234.5", description: " Lunch ", category: "1" };
  check("an expense", same(newTransaction(form), { account_id: "5", amount: -1234.5, description: "Lunch", counterparty: undefined, note: undefined, category_id: "1", booked_at: "2026-01-10" }), newTransaction(form));
  const income = turn(form, "in", categories);
  check("turned into money in, it doesn't keep the expense's category", income.category === "" && newTransaction(income).amount === 1234.5 && newTransaction(income).category_id === null, income);
  check("a transfer's category stays", turn({ ...form, category: "3" }, "in", categories).category === "3");
  check("the same side again changes nothing", turn(form, "out", categories).category === "1");
  check("text and amount are needed", same(Object.keys(formErrors(newForm("", todayIso()))).sort(), ["amount", "description"]), formErrors(newForm("", todayIso())));
  check("not tomorrow, not zero, not a word", !!formErrors({ ...form, day: daysAgo(-1) }).day && !!formErrors({ ...form, amount: "0" }).amount && !!formErrors({ ...form, amount: "ten" }).amount);
  check("right as it is", same(formErrors(form), {}), formErrors(form));
}

const tx = {
  id: 9, account_id: 5, booked_at: "2026-01-10", amount: -45.2, currency: "EUR", description: "POS 1234", counterparty: "Lidl", category_id: 1, note: null,
} as Transaction;
{
  const form = formOf(tx);
  check("the form shows the transaction", form.side === "out" && form.amount === "45.20" && form.day === "2026-01-10" && form.payee === "Lidl" && form.category === "1", form);
  check("nothing changed: nothing sent", same(changed(tx, form), {}), changed(tx, form));
  check("only what changed is sent", same(changed(tx, { ...form, amount: "54.20", note: "my half" }), { amount: -54.2, note: "my half" }), changed(tx, { ...form, amount: "54.20", note: "my half" }));
  check("a text can be emptied, a category taken off", same(changed(tx, { ...form, payee: " ", category: "" }), { counterparty: null, category_id: null }), changed(tx, { ...form, payee: " ", category: "" }));
  check("a refund: the same amount, the other way, still groceries", same(changed(tx, { ...form, side: "in" }), { amount: 45.2 }), changed(tx, { ...form, side: "in" }));
  check("an old payment without a text can be saved", same(formErrors({ ...form, description: "" }, tx), {}));
  const later = { ...tx, booked_at: daysAgo(-3) };
  check("a day the bank itself put ahead is no mistake", same(formErrors(formOf(later), later), {}), formErrors(formOf(later), later));
  check("a day further ahead is", !!formErrors({ ...formOf(later), day: daysAgo(-4) }, later).day);
  const precise = { ...tx, amount: -0.1234 };
  check("four decimals stay", same(changed(precise, formOf(precise)), {}), formOf(precise));
}
{
  const open = { ...tx, amount: 45.2, direction_unknown: true };
  const form = formOf(open);
  check("the bank didn't say: no side is chosen for the user", form.side === "" && same(changed(open, form), {}), form);
  check("the answer is sent, also when it is the side the row had", same([changed(open, { ...form, side: "in" }), changed(open, { ...form, side: "out" })], [{ amount: 45.2 }, { amount: -45.2 }]));
  check("another amount needs a side", !!formErrors({ ...form, amount: "50" }, open).side && !formErrors({ ...form, note: "x" }, open).side);
}
{
  setHideValues(true);
  const form = formOf(tx);
  check("hidden amounts: the field doesn't show it", form.amount === "" && same(formErrors(form, tx), {}) && same(changed(tx, form), {}), form);
  check("but the side can still be changed", same(changed(tx, { ...form, side: "in" }), { amount: 45.2 }));
  check("and a new amount typed", same(changed(tx, { ...form, amount: "50" }), { amount: -50 }));
  setHideValues(false);
}
check("which list a category belongs to", same([kindOf("1", categories), kindOf("", categories), kindOf("77", categories)], ["expense", undefined, undefined]));
done();
