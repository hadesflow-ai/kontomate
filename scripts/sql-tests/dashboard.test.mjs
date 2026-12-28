// The dashboard's change over 30 days, goals and "needs attention".
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

/** A database on `day` with cash (typed in) and a fund of the given values, and net worth snapshots { date: [cash, investments] }. */
async function open(day, { cash = 0, fund = 0, snapshots = {} } = {}) {
  at(`${day}T12:00:00Z`);
  const db = await openTestDb();
  const account = (await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', 'Bank', 'Bank') RETURNING id)
    INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', 'Bank', 'bank', 'EUR' FROM c RETURNING id::int`)).id;
  if (cash) await db.one("INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES ($1, $2, $3, 'EUR') RETURNING amount", [account, day, cash]);
  if (fund) await db.finance("portfolio.manual_upsert", { asset: { symbol: "FUND", name: "Fund", asset_class: "fund" }, quantity: 1, price: fund, price_currency: "EUR" });
  for (const [as_of, [c, i]] of Object.entries(snapshots)) {
    await db.one("INSERT INTO net_worth_snapshots (as_of, total_eur, cash_eur, investments_eur) VALUES ($1, $2, $3, $4) RETURNING as_of", [as_of, c + i, c, i]);
  }
  const goal = (name, metric, target_amount, extra = {}) => db.finance("goals.upsert", { name, metric, target_amount, ...extra });
  return { ...db, account, goal };
}

// 1. The change over 30 days
for (const [as_of, want] of [["2026-11-20", 1000], ["2026-11-10", 1000], ["2026-11-09", null], ["2026-05-01", null], ["2026-11-25", null]]) {
  const db = await open("2026-12-20", { cash: 5000, snapshots: { [as_of]: [4000, 0] } });
  const o = await db.finance("dashboard.overview");
  check(`change with a snapshot of ${as_of} only`, [o.change_30d_eur, o.change_30d_pct], [want, want && 25]);
}

// 2. Goals: each measured by its own kind of money
{
  // cash has been flat at 5000 for 90 days, the investments grew from 10000 to 40000
  const db = await open("2026-12-20", { cash: 5000, fund: 40000, snapshots: { "2026-09-21": [5000, 10000] } });
  await db.goal("Cash", "cash", 10000);
  await db.goal("Fund", "investments", 50000);
  await db.goal("All", "net_worth", 60000);
  await db.goal("By hand", "manual", 1000, { manual_current: 100 });
  await db.goal("Reached", "cash", 4000);
  await db.goal("In 100 years", "investments", 12000000);
  const list = await db.finance("goals.list");
  const goals = Object.fromEntries(list.items.map((g) => [g.name, [g.monthly_growth_eur, g.eta]]));
  // 30000 in 90 days are 10146.67 a month: 10000 more take 30 days, 15000 more take 45
  check("cash that doesn't grow has no date, investments go by their own growth", goals, { Cash: [0, null], Fund: [10146.67, "2027-01-19"],
    All: [10146.67, "2027-02-03"], "By hand": [null, null], Reached: [0, "2026-12-20"], "In 100 years": [10146.67, null] });
  check("the dashboard shows the same goals", (await db.finance("dashboard.overview")).goals, list.items);
}
{
  // one cent in 90 days: a date beyond any calendar used to make the dashboard, the goals and the report fail
  const db = await open("2026-12-20", { cash: 5000.01, snapshots: { "2026-09-21": [5000, 0] } });
  await db.goal("Million", "net_worth", 1000000);
  check("a tiny growth: no date and no error", (await db.finance("goals.list")).items.map((g) => g.eta), [null]);
  check("the dashboard opens", (await db.finance("dashboard.overview")).goals.length, 1);
  check("the monthly figures too", (await db.one("SELECT api.job_monthly_stats('2026-11', 1) AS r")).r.goals.length, 1);
}

// 3. The month's net worth in the report: only from snapshots near its first and last day
{
  const db = await open("2026-12-20", { cash: 5000, snapshots: { "2026-06-01": [1000, 0], "2026-11-24": [4500, 0] } });
  const stats = async () => { const { r } = await db.one("SELECT api.job_monthly_stats('2026-11', 1) AS r"); return [r.net_worth_start_eur, r.net_worth_end_eur]; };
  check("June says nothing about 1 November", await stats(), [null, 4500]);
  await db.one("INSERT INTO net_worth_snapshots (as_of, total_eur, cash_eur, investments_eur) VALUES ('2026-10-28', 4000, 4000, 0) RETURNING as_of");
  check("28 October does", await stats(), [4000, 4500]);
}

// 4. What needs attention
{
  const db = await open("2026-12-20", { cash: 1000 });
  const attention = async () => (await db.finance("dashboard.attention")).items;
  const codes = async () => (await attention()).map((i) => i.code);
  check("nothing to do in a new account", await attention(), []);

  const { items: cats } = await db.finance("categories.list");
  const cat = (name) => cats.find((c) => c.name === name).id;
  const pay = (booked_at, amount, category = null, currency = "EUR", account = db.account, text = "Shop") => db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, category_id, description)
    VALUES ($1, 'x-' || gen_random_uuid(), $2, $3, $4, $5, $6) RETURNING id`, [account, booked_at, amount, currency, category, text]);
  await pay("2026-12-02", -10);
  await pay("2026-11-30", -10);
  await pay("2026-10-30", -10); // too old to bring up
  check("payments without a category, this month and last", await attention(), [{ code: "uncategorized", params: { count: 2, month: "2026-12" }, link: "/budget" }]);

  const [food, fun] = [cat("Ресторанти и кафе"), cat("Развлечения")];
  await db.finance("categories.upsert", { id: food, name: "Ресторанти и кафе", kind: "expense", monthly_budget: 100 });
  await db.finance("categories.upsert", { id: fun, name: "Развлечения", kind: "expense", monthly_budget: 50 });
  await pay("2026-12-03", -100, food);
  await pay("2026-11-03", -500, food);
  check("a limit just reached isn't over, and last month's is history", await codes(), ["uncategorized"]);
  await pay("2026-12-04", -45, food);
  await pay("2026-12-04", -60, fun);
  check("over the limit: the largest one by name", (await attention())[0], { code: "budget_over",
    params: { count: 2, name: "Ресторанти и кафе", spent_eur: 145, budget_eur: 100, over_eur: 45 }, link: "/budget" });
  await pay("2026-12-05", 80, food); // a refund
  check("a refund brings it back under", (await attention())[0].params, { count: 1, name: "Развлечения", spent_eur: 60, budget_eur: 50, over_eur: 10 });

  const savings = (await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', 'Savings', 'Savings') RETURNING id)
    INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', 'Savings', 'bank', 'EUR' FROM c RETURNING id::int`)).id;
  await pay("2026-12-10", -300, null, "EUR", db.account, "Transfer to savings");
  await pay("2026-12-10", 300, null, "EUR", savings, "Transfer to savings");
  const pairs = (await db.finance("transfers.candidates")).total;
  check("a possible transfer, as on the Accounts page", [pairs, (await attention())[0]], [1, { code: "transfers_suggested", params: { count: 1 }, link: "/accounts" }]);

  await pay("2026-12-11", -117000, food, "RSD");
  await db.finance("portfolio.manual_upsert", { asset: { symbol: "LOSTCOIN", name: "Lost", asset_class: "crypto" }, quantity: 1 });
  check("money that isn't in the totals, the biggest thing first", (await attention())[0],
    { code: "unvalued", params: { count: 2, kind: "position", name: "LOSTCOIN", currency: null, reason: "no_price" }, link: "/portfolio" });

  const connect = (name, status, expires, retry = null) => db.one(`INSERT INTO connections (provider, external_id, name, status, consent_expires_at, retry_after)
    VALUES ('enable_banking', $1, $1, $2, $3, $4) RETURNING id`, [name, status, expires, retry]);
  await connect("Later Bank", "active", "2027-01-05T10:00:00Z");
  await connect("Busy Bank", "error", null, "2026-12-20T20:00:00Z"); // read again tonight: the bank's daily limit
  check("a consent of 16 days and a pause aren't news", (await codes())[0], "unvalued");
  await connect("Soon Bank", "active", "2027-01-03T10:00:00Z");
  await connect("Sooner Bank", "active", "2026-12-24T10:00:00Z");
  check("a consent about to end", (await attention())[0], { code: "consent_ending", params: { count: 2, name: "Sooner Bank", date: "2026-12-24", days: 4 }, link: "/connections" });
  await connect("Broken Bank", "error", null);
  await connect("Expired Bank", "expired", "2026-12-01T10:00:00Z");
  const all = await attention();
  check("a broken connection comes first, one whose consent is gone by name", all[0], { code: "connection_broken", params: { count: 2, name: "Expired Bank", expired: true }, link: "/connections" });
  check("at most five, the least important left out", all.map((i) => i.code), ["connection_broken", "consent_ending", "unvalued", "transfers_suggested", "budget_over"]);
}

// 5. A payment without a direction, and an account that is imported and connected (accounts.list: same_as)
{
  const db = await open("2026-12-20", { cash: 1000 });
  await db.finance("categories.list"); // the first call creates the categories
  await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, category_id, direction_unknown)
    SELECT $1, 'x', '2026-12-10', 10, 'EUR', (SELECT id FROM categories WHERE name = 'Заплата'), true RETURNING id`, [db.account]);
  await db.one("UPDATE accounts SET iban = 'BG…5501', name = 'Current' WHERE id = $1 RETURNING id", [db.account]);
  await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name, institution) VALUES ('enable_banking', 'b', 'Bank', 'Bank') RETURNING id)
    INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban) SELECT id, 'main', 'Bank EUR', 'bank', 'EUR', 'BG…5501' FROM c RETURNING id`);
  const { items } = await db.finance("dashboard.attention");
  check("a payment whose direction isn't known", items[0], { code: "direction_unknown", params: { count: 1 }, link: "/accounts" });
  await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, direction_unknown, is_pending)
    VALUES ($1, 'y1', '2026-12-11', -10, 'EUR', false, false), ($1, 'y2', '2026-12-12', 10, 'EUR', true, false), ($1, 'y3', '2026-12-13', -10, 'EUR', false, true) RETURNING id`, [db.account]);
  const open_ = (await db.finance("dashboard.attention")).items.find((i) => i.code === "uncategorized");
  const { total } = await db.finance("transactions.list", { from: "2026-12-01", to: "2026-12-31", category_id: "none" });
  check("the notice counts what the list behind it shows, without payments still pending", [open_?.params.count, total], [2, 2]);
  check("the same account twice", items.slice(1), [{ code: "same_account", params: { count: 1, name: "Current" }, link: "/accounts" }]);
}

finish("dashboard");
