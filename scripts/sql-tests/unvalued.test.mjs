// Money without an exchange rate or a price: the totals leave it out and say so, instead of counting it as 0.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

at("2026-12-20T12:00:00Z");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const cat = (name) => cats.find((c) => c.name === name).id;
const account = async (name, currency, hidden = false) => (await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', $1, $1) RETURNING id)
  INSERT INTO accounts (connection_id, external_id, name, kind, currency, is_hidden) SELECT id, 'main', $1, 'bank', $2, $3 FROM c RETURNING id::int`, [name, currency, hidden])).id;
const balance = (id, amount, currency) => db.one("INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES ($1, '2026-12-19', $2, $3) RETURNING amount", [id, amount, currency]);
const pay = (id, booked_at, amount, currency, category = null, pending = false) => db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, category_id, is_pending)
  VALUES ($1, 'x-' || gen_random_uuid(), $2, $3, $4, $5, $6) RETURNING id`, [id, booked_at, amount, currency, category, pending]);

check("nothing to report in a new account", (await db.finance("dashboard.overview")).unvalued, []);

const eur = await account("Euro bank", "EUR");
const rsd = await account("Belgrade bank", "RSD");
const hidden = await account("Old bank", "RSD", true);
await balance(eur, 1000, "EUR");
await balance(rsd, 1000000, "RSD");
await balance(hidden, 500, "RSD");
await pay(eur, "2026-12-01", -100, "EUR", cat("Храна и супермаркет"));
await pay(rsd, "2026-12-01", -117000, "RSD", cat("Жилище и наем"));
await pay(rsd, "2026-12-05", -900, "RSD");
await pay(rsd, "2026-12-06", -5000, "RSD", cat("Вътрешен превод")); // a transfer counts nowhere, so nothing is missing
await pay(rsd, "2026-12-07", -300, "RSD", null, true); // pending
await pay(rsd, "2026-11-07", -400, "RSD"); // another month

// A: worth 1000, cost 800. A coin nobody has a price for, cost 5000. A fund in a currency without a rate.
const add = (symbol, asset_class, quantity, avg_cost, extra = {}) => db.finance("portfolio.manual_upsert", { asset: { symbol, name: symbol, asset_class }, quantity, avg_cost, cost_currency: "EUR", ...extra });
await add("GOOD", "stock", 10, 80, { price: 100 });
await add("LOSTCOIN", "crypto", 5, 1000);
await add("RSFUND", "fund", 1, 50, { price: 70000, price_currency: "RSD" });

const portfolio = await db.finance("portfolio.holdings");
check("a position without a value stays out of cost and gain", portfolio.totals, { value_eur: 1000, cost_eur: 800, pnl_eur: 200, unpriced: 2 });
check("the list says why", portfolio.items.map((i) => [i.symbol, i.unvalued]).sort(), [["GOOD", null], ["LOSTCOIN", "no_price"], ["RSFUND", "no_rate"]]);
check("no empty shares in the breakdown", portfolio.by_class, { stock: 1000 });

const overview = await db.finance("dashboard.overview");
check("the known money still counts", [overview.net_worth.total_eur, overview.month.expenses_eur], [2000, 100]);
const want = [
  { kind: "account", name: "Belgrade bank", currency: "RSD", count: 1, reason: "no_rate" },
  { kind: "position", name: "LOSTCOIN", currency: null, count: 1, reason: "no_price" },
  { kind: "position", name: "RSFUND", currency: "RSD", count: 1, reason: "no_rate" },
  { kind: "transactions", name: null, currency: "RSD", count: 2, reason: "no_rate" },
];
const sorted = (list) => list.map((u) => ({ kind: u.kind, name: u.name, currency: u.currency, count: u.count, reason: u.reason }));
check("dashboard: what isn't in the totals", sorted(overview.unvalued), want);
check("budget: the month's payments that aren't in its totals", sorted((await db.finance("budget.month", { month: "2026-12" })).unvalued), want.slice(3));
check("budget: each month its own", sorted((await db.finance("budget.month", { month: "2026-11" })).unvalued), [{ ...want[3], count: 1 }]);
const stats = (await db.one("SELECT api.job_monthly_stats('2026-12', 1) AS r")).r;
check("the monthly report knows it too", [stats.unvalued.length, stats.portfolio.unvalued.length], [1, 3]);

await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { RSD: 117 }, prices: [] })]);
const rated = await db.finance("dashboard.overview");
check("with a rate only the coin is left", [sorted(rated.unvalued), rated.month.expenses_eur], [[want[1]], 1107.69]);

finish("unvalued");
