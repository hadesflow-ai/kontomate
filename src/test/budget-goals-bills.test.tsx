// Budget, monthly plan, goals, and bills and subscriptions: what the pages say about the numbers.
import { check, done } from "../../server/test/harness";
import { activate } from "@/lib/test/languages";
import type { BillList, BudgetMonth, DetectedSubscription, Goal } from "@/lib/finance-types";
import Budget from "@/pages/Budget";
import Goals from "@/pages/Goals";
import Plan from "@/pages/Plan";
import Subscriptions from "@/pages/Subscriptions";
import { currentPeriod } from "@/lib/format";
import { pageHtml, pageText, textOf } from "./pages";

await activate("en");
const missing = (text: string, ...parts: string[]) => parts.filter((p) => !text.includes(p));
const inOrder = (text: string, ...parts: string[]) => parts.every((p, i) => text.includes(p) && (i === 0 || text.indexOf(p) > text.indexOf(parts[i - 1])));

// ---- Budget
const cat = (id: number, name: string, budget_eur: number | null, spent_eur: number, kind = "expense") => ({ id, name, kind, icon: null, color: null, budget_eur, spent_eur, count: 1 });
const budget = (over: Partial<BudgetMonth> = {}, totals: Partial<BudgetMonth["totals"]> = {}): BudgetMonth => ({
  period: currentPeriod(), unvalued: [], daily: [], last_months: [],
  plan: { income_monthly_eur: 0, expenses_monthly_eur: 0, investments_monthly_eur: 0, free_monthly_eur: 0 },
  totals: { income_eur: 2000, expenses_eur: 400, uncategorized_eur: 0, budget_eur: 500, limited_spent_eur: 320, unlimited_spent_eur: 80, ...totals },
  categories: [cat(1, "Groceries", 500, 320), cat(2, "Gifts", null, 80), cat(3, "Salary", null, 2000, "income")], ...over,
});
const budgetPage = (data: BudgetMonth) => pageHtml(<Budget />, [["budget.month", data, { month: data.period }], ["rules.list", { items: [] }]]);
const html = budgetPage(budget()), text = textOf(html);
check("the limits are compared with what was spent against them, not with all spending", missing(text, "Expenses | €400.00 | Limits: €320.00 of €500.00").length === 0, text);
check("spending without a limit is a group of its own", inOrder(text, "With a limit | €320.00 / €500.00 | Groceries", "Without a limit | €80.00 | Gifts"), text);
check("what is left of the income is called the same as in the cash flow", missing(text, "Left over | €1,600.00 | 80% of income").length === 0 && !text.includes("Saved |"), text);
check("no plan: no plan of 0", !text.includes("Plan: €0.00"), text);
check("the legend has the colour of the bars", html.includes("var(--chart-1)") && !/bg-primary"[^>]*><\/span>Expenses/.test(html), html.match(/<span class="h-2.5[^>]*>/g));
const refund = budgetPage(budget({ categories: [cat(1, "Clothes", 100, -25)] }, { limited_spent_eur: -25, unlimited_spent_eur: 0, expenses_eur: -25, income_eur: 0 })), refundText = textOf(refund);
check("more refunds than spending is a refund, with an empty bar", missing(refundText, "€25.00 refunded").length === 0 && !/width:\s*-/.test(refund), refundText);
const less = textOf(budgetPage(budget({}, { income_eur: 100, expenses_eur: 400 })));
check("more spent than earned: no negative percentage of the income", missing(less, "Left over | −€300.00").length === 0 && !less.includes("% of income"), less);
const rsd = textOf(budgetPage(budget({ unvalued: [{ kind: "transactions", name: null, currency: "RSD", count: 2, reason: "no_rate" }] })));
check("payments without an exchange rate are named", missing(rsd, "2 amounts have no exchange rate and aren't counted").length === 0, rsd);

// ---- Monthly plan
const planText = pageText(<Plan />, [["plan.summary", { income: [], expenses: [], totals: { income_monthly_eur: 10, expenses_monthly_eur: 0, investments_monthly_eur: 0, free_monthly_eur: 10 } }], ["categories.list", { items: [] }]]);
check("the plan says that its rest is planned", missing(planText, "Monthly plan", "Planned left over | €10.00").length === 0, planText);

// ---- Goals
const goal = (over: Partial<Goal>): Goal => ({ id: 1, name: "House", target_amount: 50000, currency: "EUR", target_date: null, metric: "net_worth", manual_current: null, current: 20000, monthly_growth_eur: 250, progress_pct: 40, eta: "2036-12-26", needed_per_month: null, ...over });
const goals = (...items: Goal[]) => pageText(<Goals />, [["goals.list", { monthly_growth_eur: 999, items }]]);
const paces: [string, string, string[], string[]][] = [
  ["a growing goal says when", goals(goal({})), ["At the current pace (+€250.00 a month) you reach it around 26/12/2036."], []],
  ["a shrinking one says it won't be reached", goals(goal({ monthly_growth_eur: -117.45, eta: null })), ["At the current pace (−€117.45 a month) you won't reach this goal."], ["40% done"]],
  ["with a deadline also what is needed", goals(goal({ monthly_growth_eur: -117.45, eta: null, target_date: "2099-01-01", needed_per_month: 34.72 })), ["won't reach this goal. To make it on time: €34.72 per month."], []],
  ["a very slow one doesn't name a date", goals(goal({ monthly_growth_eur: 3, eta: null })), ["At the current pace (+€3.00 a month) it takes more than 50 years."], ["won't reach"]],
  ["a goal by hand has no pace", goals(goal({ metric: "manual", manual_current: 20000, monthly_growth_eur: null, eta: null })), ["40% done."], ["At the current pace", "30 days"]],
  ["without history it says so", goals(goal({ monthly_growth_eur: null, eta: null })), ["40% done.", "after 30 days"], ["At the current pace"]],
  ["a deadline that has passed", goals(goal({ monthly_growth_eur: null, eta: null, target_date: "2020-01-01" })), ["The deadline has passed."], []],
  ["a reached goal", goals(goal({ current: 60000, progress_pct: 100, monthly_growth_eur: -5 })), ["Goal reached."], ["At the current pace"]],
];
for (const [name, page, yes, no] of paces) check(`goals: ${name}`, missing(page, ...yes).length === 0 && no.every((p) => !page.includes(p)) && !page.includes("€999.00"), page);

// ---- Bills and subscriptions
const sub = (id: number, name: string, over: Partial<DetectedSubscription>): DetectedSubscription => ({
  id, display_name: name, kind: "subscription", account_id: 1, account_name: "Current account", avg_amount: 10, currency: "EUR", avg_amount_eur: 10, charges: 12, amount: 10,
  amount_eur: 10, last_amount: 10, prev_amount: null, price_changed_at: null, state: "upcoming", first_seen: "2026-01-05", last_seen: "2026-12-05", next_expected: "2027-01-05", status: "active", ...over,
} as DetectedSubscription);
const bills: BillList = {
  monthly_eur: 20, bills_monthly_eur: 80, monthly_total_eur: 100, upcoming_total_eur: 90, missed_count: 1, items: [
    sub(1, "Spotify", { next_expected: "2027-01-20" }), sub(2, "Electricity", { kind: "bill", amount: 80, amount_eur: 80, next_expected: "2027-01-10" }), sub(3, "Netflix", { next_expected: "2026-12-20", state: "missed" }),
    sub(4, "Old gym", { status: "ended", state: null, next_expected: null, last_seen: "2026-08-01" }), sub(5, "Lidl", { status: "ignored", state: null }),
  ],
} as BillList;
const billText = pageText(<Subscriptions />, [["subscriptions.list", bills]]);
check("two groups with their monthly sum, each by the next payment", inOrder(billText, "Subscriptions | €20.00 per month", "Netflix", "Spotify", "Bills | €80.00 per month", "Electricity"), billText);
check("every payment is listed once", ["Netflix", "Spotify", "Electricity", "Old gym", "Lidl"].every((n) => billText.split(n).length === 2), billText);
check("a missed one says so", missing(billText, "Didn't come", "Expected around 20/12/2026, no charge since").length === 0, billText);
check("ended and hidden ones come after, without a next date", inOrder(billText, "Electricity", "Ended (1)", "Old gym", "Last payment on 01/08/2026", "Hidden (1)", "Lidl"), billText);
check("the account is named", missing(billText, "12 payments since 05/01/2026, Current account").length === 0, billText);

done();
