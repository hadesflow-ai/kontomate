// Positions: buying more of an asset, several rows of one asset in a file or a platform's answer, and amounts
// without a price or an exchange rate.
import { check, finish, openTestDb } from "./lib.mjs";
import { restart } from "./restart.mjs";

const db = await openTestDb();
await db.finance("settings.get"); // the first call creates the accounts for assets typed by hand
await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { USD: 1.1 }, prices: [] })]);

const holdings = async () => db.finance("portfolio.holdings");
const position = async (symbol, platform) => (await holdings()).items.find((i) => i.symbol === symbol && (!platform || i.platform === platform));
const brief = (i) => i && { quantity: i.quantity, avg_cost: Math.round(i.avg_cost * 100) / 100, currency: i.cost_currency, cost: i.cost_eur, value: i.value_eur, gain: i.pnl_eur };

// "Add asset" for something already held: the average cost of both lots.
const asset = (symbol, asset_class = "other") => ({ asset: { symbol, name: symbol, asset_class } });
const add = (symbol, quantity, avg_cost, extra = {}) => db.finance("portfolio.manual_upsert", { ...asset(symbol), quantity, avg_cost, cost_currency: "EUR", ...extra });
await add("BAR", 100, 50);
await add("BAR", 10, 120, { price: 120 });
check("100 g at 50 and 10 g at 120: the average of both", brief(await position("BAR")), { quantity: 110, avg_cost: 56.36, currency: "EUR", cost: 6200, value: 13200, gain: 7000 });

await add("FUND", 10, 100);
await add("FUND", 10, 220, { cost_currency: "USD", price: 200, price_currency: "EUR" });
check("two currencies: the average in EUR", brief(await position("FUND")), { quantity: 20, avg_cost: 150, currency: "EUR", cost: 3000, value: 4000, gain: 1000 });

await add("USFUND", 10, 100, { cost_currency: "USD" });
await add("USFUND", 30, 200, { cost_currency: "USD", price: 165, price_currency: "USD" });
check("one currency: the average stays in it", brief(await position("USFUND")), { quantity: 40, avg_cost: 175, currency: "USD", cost: 6363.64, value: 6000, gain: -363.64 });

await add("KEEP", 10, 100);
await add("KEEP", 5, undefined);
await add("KEEP", 5, 9000, { cost_currency: "RSD" }); // no exchange rate for it
check("more without a cost, or in a currency without a rate: the average stays", [(await position("KEEP")).quantity, (await position("KEEP")).avg_cost], [20, 100]);

await add("GIFT", 100, undefined);
await add("GIFT", 10, 120, { price: 120 });
check("an unknown earlier cost stays unknown", [(await position("GIFT")).avg_cost, (await position("GIFT")).pnl_eur], [null, null]);

const bar = await position("BAR");
await db.finance("portfolio.manual_upsert", { id: bar.id, quantity: 5, avg_cost: 60, cost_currency: "EUR" });
check("editing a position still replaces its figures", brief(await position("BAR")), { quantity: 5, avg_cost: 60, currency: "EUR", cost: 300, value: 600, gain: 300 });

// One ticker on two lines of a positions file.
await db.finance("portfolio.import_holdings", { platform: "Broker", rows: [
  { symbol: "ACME", quantity: 10, avg_cost: 100, price: 210, currency: "EUR" }, { symbol: "ACME", quantity: 10, avg_cost: 200, price: 210, currency: "EUR" }] });
check("a file with two lots of one stock: both costs count", brief(await position("ACME")), { quantity: 20, avg_cost: 150, currency: "EUR", cost: 3000, value: 4200, gain: 1200 });

// One fund with two listings: the same ISIN under two tickers, or one ticker in two currencies.
const store = (provider, rows) => db.internal("sync.store", { provider, connection: { external_id: "default", name: provider },
  accounts: [{ external_id: "main", name: provider, kind: "broker", currency: "EUR", holdings: rows }] });
const listing = (symbol, currency, quantity, value, cost, extra = {}) => ({
  asset: { symbol, name: symbol, asset_class: "etf", currency, isin: "IE00TEST0001", price_source: "provider" }, quantity, avg_cost: cost / quantity,
  provider_price: value / quantity, provider_price_currency: currency, provider_value: value, provider_value_currency: currency, cost_currency: currency, ...extra });
const t212 = [listing("VWCE", "EUR", 10, 1200, 1000), listing("VWRA", "USD", 5, 660, 400, { provider_value: 600, provider_value_currency: "EUR", cost_currency: "EUR" })];
await store("trading212", t212);
const twice = brief(await position("VWCE", "trading212"));
check("two listings of one fund add up", twice, { quantity: 15, avg_cost: 93.33, currency: "EUR", cost: 1400, value: 1800, gain: 400 });
await store("trading212", t212);
check("the next sync doesn't add them again", brief(await position("VWCE", "trading212")), twice);
await store("trading212", [t212[0]]);
check("one listing sold: the other stays", brief(await position("VWCE", "trading212")), { quantity: 10, avg_cost: 100, currency: "EUR", cost: 1000, value: 1200, gain: 200 });

await store("ibkr", [listing("VUAA", "USD", 100, 11000, 8800, { asset: { symbol: "VUAA", name: "VUAA", asset_class: "etf", currency: "USD", price_source: "provider" } }),
  listing("VUAA", "EUR", 20, 2000, 1000, { asset: { symbol: "VUAA", name: "VUAA", asset_class: "etf", currency: "EUR", price_source: "provider" } })]);
check("one ticker in two currencies: 11,000 USD and 2,000 EUR", brief(await position("VUAA", "ibkr")), { quantity: 120, avg_cost: 75, currency: "EUR", cost: 9000, value: 12000, gain: 3000 });

// A second positions file of one platform (Revolut has one for stocks and one for crypto).
const file = (c) => [{ sha256: c.repeat(64), name: `${c}.csv`, rows: 1 }];
const stocks = [{ symbol: "AAPL", name: "Apple", quantity: 10, price: 400, currency: "EUR" }];
const coins = [{ symbol: "XYZ", asset_class: "crypto", quantity: 3, price: 100, currency: "EUR" }];
const total = async (platform) => (await holdings()).by_platform[platform] ?? 0;
const accountsNow = async () => (await db.one("SELECT count(*)::int AS n FROM accounts")).n;
const assetsNow = async () => (await db.one("SELECT count(*)::int AS n FROM assets")).n;
const fileHoldings = async (name) => (await db.all("SELECT a.symbol FROM imported_files f, unnest(api.file_holdings(f)) x(id) JOIN holdings h ON h.id = x.id JOIN assets a ON a.id = h.asset_id WHERE f.file_name = $1 ORDER BY 1", [name])).map((r) => r.symbol);

let before = [await accountsNow(), await assetsNow()];
const first = await db.finance("portfolio.import_check", { platform: "Revolut", rows: stocks });
check("a platform's first file: nothing goes", { ...first }, { held: 0, positions: 1, missing: [], missing_eur: 0 });
check("checking saves nothing", [await accountsNow(), await assetsNow()], before);
await db.finance("portfolio.import_holdings", { platform: "Revolut", rows: stocks, files: file("a") });

const second = await db.finance("portfolio.import_check", { platform: "revolut", rows: coins });
check("the second file: the stocks would go", [second.held, second.positions, second.missing.map((m) => [m.symbol, m.name, m.quantity, m.value_eur]), second.missing_eur],
  [1, 1, [["AAPL", "Apple", 10, 4000]], 4000]);
check("checking changed nothing", await total("Revolut"), 4000);
const kept = await db.finance("portfolio.import_holdings", { platform: "Revolut", rows: coins, files: file("b"), keep_missing: true });
check("kept: both files count", [await total("Revolut"), kept.imported, kept.removed], [4300, 1, []]);
check("each file knows its own positions", [await fileHoldings("a.csv"), await fileHoldings("b.csv")], [["AAPL"], ["XYZ"]]);

await db.finance("portfolio.import_holdings", { platform: "Revolut", rows: [{ ...stocks[0], quantity: 5 }], files: file("c"), keep_missing: true });
check("the same stock in a newer file replaces its old figures", [await total("Revolut"), await fileHoldings("a.csv"), await fileHoldings("c.csv")], [2300, [], ["AAPL"]]);
const replaced = await db.finance("portfolio.import_holdings", { platform: "Revolut", rows: coins, files: file("d") });
check("without keep_missing the file replaces the platform, and says what went", [await total("Revolut"), replaced.removed.map((m) => m.symbol)], [300, ["AAPL"]]);
check("a bad row is refused by the check too", await db.failsWith("portfolio.import_check", { platform: "Revolut", rows: [{ symbol: "AAPL", quantity: 0 }] }), "row_invalid:1");

// Positions saved by 0.1.2 have no link to their file; the next start finds it.
await db.one("UPDATE holdings SET import_id = NULL WHERE account_id = (SELECT account_id FROM imported_files WHERE file_name = 'd.csv') RETURNING id");
await restart(db);
check("positions from 0.1.2 are linked to their file", await fileHoldings("d.csv"), ["XYZ"]);
// Files from before they noted their account: the moment they were saved is enough.
await db.one("UPDATE holdings SET import_id = NULL WHERE account_id = (SELECT account_id FROM imported_files WHERE file_name = 'd.csv') RETURNING id");
await db.one("UPDATE imported_files SET account_id = NULL WHERE file_name = 'd.csv' RETURNING id");
await restart(db);
check("also when the file doesn't say which account", await fileHoldings("d.csv"), ["XYZ"]);

// Undoing a positions file takes the positions that still come from it, and only those.
const undo = async (name, dry_run = false) => db.finance("imports.undo", { id: (await db.one("SELECT id FROM imported_files WHERE file_name = $1", [name])).id, dry_run });
await db.finance("portfolio.import_holdings", { platform: "Broker", rows: stocks, files: file("e") });
await db.finance("portfolio.import_holdings", { platform: "Broker", rows: coins, files: file("f"), keep_missing: true });
check("undo says how many of the older file's positions go", (await undo("e.csv", true)).positions, 1);
check("undoing the newer file keeps the older one's", [(await undo("f.csv")).positions, await total("Broker")], [1, 4000]);
const emptied = await undo("e.csv");
check("undoing the last one empties the platform", [emptied.positions, emptied.account_removed, await total("Broker")], [1, true, 0]);

// A price typed for a position from a file (Portfolio, "Add price") holds until a file brings one.
{
  const [row] = [{ symbol: "NVDX", name: "Nvidia", asset_class: "stock", quantity: 10, avg_cost: 90, currency: "EUR" }];
  const month = (...rows) => db.finance("portfolio.import_holdings", { platform: "Monthly", rows });
  const type = async (price) => {
    const { asset_id } = await position("NVDX", "Monthly");
    await db.finance("assets.upsert", { id: asset_id, price_source: "manual" });
    await db.finance("assets.set_price", { asset_id, price, currency: "EUR" });
  };
  const worth = async () => { const h = await position("NVDX", "Monthly"); return [h.price, h.price_currency, h.value_eur]; };
  await month(row);
  check("a file without a price", (await worth())[2], null);
  await type(100);
  check("the typed price counts", await worth(), [100, "EUR", 1000]);
  await month(row);
  check("also after another file without one", await worth(), [100, "EUR", 1000]);
  await db.finance("portfolio.import_check", { platform: "Monthly", rows: [{ ...row, price: 150 }] });
  check("checking a file changes no price", await worth(), [100, "EUR", 1000]);
  await month({ ...row, price: 150 });
  check("next month's file has a price: that one counts", await worth(), [150, "EUR", 1500]);
  await month({ ...row, price: 176, currency: "USD" });
  check("in its own currency", await worth(), [176, "USD", 1600]);
  await type(170);
  check("the user can still correct it", await worth(), [170, "EUR", 1700]);
  await month({ ...row, quantity: 5, price: 180 }, { ...row, quantity: 15, price: 200 });
  check("two lines of one stock: the average", await worth(), [195, "EUR", 3900]);
  await month({ ...row, price: 0 });
  check("nothing is not a price", await worth(), [195, "EUR", 1950]);
  await month({ ...row, price: 21000, currency: "RSD" });
  check("a price without an exchange rate leaves the typed one", await worth(), [195, "EUR", 1950]);
  // The platform is connected later and reports the same stock.
  const sync = (price, currency = "EUR") => store("etoro", [{ asset: { symbol: "NVDX", name: "Nvidia", asset_class: "stock", currency, private: true }, quantity: 10, provider_price: price, provider_price_currency: currency }]);
  const live = async () => { const h = await position("NVDX", "etoro"); return [h.price, h.price_currency, h.value_eur]; };
  await type(100);
  await sync(160);
  check("a connected platform's price replaces the typed one too", await live(), [160, "EUR", 1600]);
  await sync(21000, "RSD");
  check("but not one without an exchange rate", await live(), [160, "EUR", 1600]);
  await month({ symbol: "BTC", asset_class: "crypto", quantity: 1, price: 5, currency: "EUR" });
  check("a shared price is never set by a file", await db.one("SELECT count(*)::int AS n FROM prices_latest p JOIN assets a ON a.id = p.asset_id WHERE a.symbol = 'BTC' AND p.price = 5"), { n: 0 });
}

// A recurring investment moves to another currency: what was paid so far has none of its own and is converted.
{
  const plan = { name: "Fund", platform: "Broker", day_of_month: 5 };
  const { item: { id } } = await db.finance("recurring.upsert", { ...plan, amount: 100, currency: "USD" });
  for (const period of ["2025-11", "2025-12"]) await db.finance("recurring.mark_done", { id, period });
  const paid = async () => { const i = (await db.finance("recurring.list")).items.find((x) => x.id === id); return [i.currency, i.amount, i.total_invested, i.history.map((h) => h.amount)]; };
  check("200 dollars paid", await paid(), ["USD", 100, 200, [100, 100]]);
  await db.finance("recurring.upsert", { ...plan, id, amount: 100, currency: "USD", note: "monthly" });
  check("the same currency changes nothing", await paid(), ["USD", 100, 200, [100, 100]]);
  await db.finance("recurring.upsert", { ...plan, id, amount: 60, currency: "EUR" });
  check("in euros they are 181.82, not 200", await paid(), ["EUR", 60, 181.82, [90.91, 90.91]]);
  check("without a rate nothing is changed", await db.failsWith("recurring.upsert", { ...plan, id, amount: 5000, currency: "RSD" }), "invalid_currency:RSD");
  check("and nothing is lost", await paid(), ["EUR", 60, 181.82, [90.91, 90.91]]);
}

finish("portfolio");
