// Bulgaria has used the euro since 2026: what a statement, a bank or a platform still says in leva is stored in euros at
// the fixed rate and found again, and nobody can enter leva. (What is stored in leva already: server/test/leva.test.ts.)
import { account, asAdmin, balance, file, row, setNow } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";
import { restart } from "./restart.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const leva = { currency: "BGN" };
const list = async (account_id) => (await db.finance("transactions.list", { account_id, from: "2025-01-01", to: "2026-12-31", limit: 500 })).items.reverse();
const texts = async (id) => (await list(id)).map((r) => `${r.booked_at.slice(0, 10)} ${r.amount} ${r.currency} ${r.description}`);
const imp = (name, p) => db.finance("transactions.import", { files: file(name), ...p });

// A statement in leva: into a new account, the same one again, and as the bank gives it by now, in euros.
{
  const DSK = { bank: "DSK", name: "Current", kind: "bank", currency: "BGN", iban: "BG11STSA93000000001234" };
  // 1.00 and 0.99 leva are both 0.51 euros, and still two payments.
  const rows = [row("2025-11-28", -1000, "RENT", leva), row("2025-12-01", -1, "METRO", leva), row("2025-12-01", -0.99, "METRO", leva), row("2025-12-05", 3911.66, "SALARY", leva)];
  const euros = [row("2025-11-28", -511.29, "RENT"), row("2025-12-01", -0.51, "METRO"), row("2025-12-01", -0.51, "METRO"), row("2025-12-05", 2000, "SALARY")].map((r) => ({ ...r, currency: "EUR" }));
  const stored = ["2025-11-28 -511.29 EUR RENT", "2025-12-01 -0.51 EUR METRO", "2025-12-01 -0.51 EUR METRO", "2025-12-05 2000 EUR SALARY"];
  const first = await imp("dec.pdf", { new_account: DSK, rows, closing_balance: { amount: 1955.83, date: "2025-12-05", ...leva } });
  const id = first.account_id, a = await account(db, id);
  check("a new account is in euros, with its known balance", [a.currency, a.anchor_amount, a.balance, a.balance_eur], ["EUR", 1000, 1000, 1000]);
  check("its payments too", await texts(id), stored);
  for (const [name, more] of [["the same statement again", { account_id: id, rows }], ["for a new account of that IBAN", { new_account: DSK, rows }], ["in euros", { account_id: id, rows: euros }]]) {
    const r = await imp(`${name}.pdf`, more);
    check(`${name} adds nothing`, [r.account_id, r.inserted, r.skipped, await texts(id)], [id, 0, 4, stored]);
  }
  const look = async (list2) => (await db.finance("transactions.import_check", { account_id: id, rows: list2 })).existing;
  check("the review knows them", [await look(rows), await look(euros), await look([row("2025-12-01", -1, "METRO", leva), row("2025-12-01", -1, "METRO", { currency: "USD" })])], [[0, 1, 2, 3], [0, 1, 2, 3], [0]]);
}

// Into an account that is there; the first statement of 2026 has the old year in leva and the new one in euros.
{
  const { id } = await db.finance("accounts.add", { name: "Joint", kind: "bank", bank: "UBB", currency: "EUR" });
  const rows = [row("2025-12-30", -195.58, "FUEL", leva), row("2026-01-02", -50, "SHOES", { currency: "EUR" })];
  await imp("jan.pdf", { account_id: id, rows, closing_balance: { amount: 850, date: "2026-01-02" } });
  check("each row by its own currency, the balance in the account's", [await texts(id), await balance(db, id)], [["2025-12-30 -100 EUR FUEL", "2026-01-02 -50 EUR SHOES"], 850]);
  check("nothing twice", (await imp("jan 2.pdf", { account_id: id, rows })).inserted, 0);
  await imp("later.pdf", { account_id: id, rows: [row("2026-01-05", -19.56, "TAXI", { currency: "лв." })], closing_balance: { amount: 1955.83 } });
  check("a balance without a currency is in its rows'", [(await texts(id)).at(-1), await balance(db, id)], ["2026-01-05 -10 EUR TAXI", 1000]);
}

// Rows that name no currency are in the statement's.
{
  const rows = [row("2025-12-01", -195.58, "RENT")];
  const a = await imp("bare.csv", { new_account: { bank: "OBB", name: "Bare", kind: "bank", currency: "BGN" }, rows, closing_balance: { amount: 391.17 } });
  check("of a new account", [await texts(a.account_id), await balance(db, a.account_id)], [["2025-12-01 -100 EUR RENT"], 200]);
  const b = await imp("old client.csv", { platform: "Fibank", currency: "BGN", rows });
  check("of an older client", [await texts(b.account_id), (await account(db, b.account_id)).name], [["2025-12-01 -100 EUR RENT"], "Fibank (EUR)"]);
  check("whose next statement goes there too", (await imp("old client 2.csv", { platform: "Fibank", currency: "EUR", rows: [row("2026-01-01", -5, "TEA")] })).account_id, b.account_id);
}

// Positions and purchases from a file. Cash in leva is counted in leva.
{
  await db.finance("portfolio.import_holdings", { platform: "Karoll", files: file("positions.csv"), rows: [
    { symbol: "SFA", name: "Sopharma", asset_class: "stock", quantity: 100, avg_cost: 5, price: 9.77915, currency: "BGN" },
    { symbol: "BGN", name: "Cash", asset_class: "cash", quantity: 1955.83, price: 1, currency: "лв" },
    { symbol: "EUR", name: "Cash", asset_class: "cash", quantity: 200, avg_cost: null, price: 1, currency: "EUR" }] });
  const held = async (platform) => (await db.finance("portfolio.holdings")).items.filter((h) => h.platform === platform).sort((x, y) => x.symbol.localeCompare(y.symbol))
    .map((h) => [h.symbol, Number(h.quantity), h.avg_cost === null ? null : Number(h.avg_cost), h.cost_currency, Number(h.price), h.price_currency, h.value_eur, h.asset_currency ?? "EUR"]);
  check("positions", await held("Karoll"), [["EUR", 1200, null, null, 1, "EUR", 1200, "EUR"], ["SFA", 100, 2.55645941, "EUR", 5, "EUR", 500, "EUR"]]);
  await db.finance("portfolio.record_purchases", { platform: "Tavex", files: file("order.pdf"), rows: [
    { date: "2025-12-01", ref: "A1", symbol: "XAU", asset_class: "gold", quantity: 2, unit_price: 97.79, currency: "BGN" }, { date: "2025-12-02", ref: "A2", symbol: "XAU", asset_class: "gold", quantity: 1, total: 195.58, currency: "лв." }] });
  check("purchases", (await db.finance("portfolio.purchases")).items.map((x) => [Number(x.total), x.currency]), [[100, "EUR"], [100, "EUR"]]);

  // Binance's wallet, and a broker whose account is in leva.
  const sync = (provider, name, a) => db.internal("sync.store", { provider, connection: { external_id: "default", name }, accounts: [{ external_id: "wallet", name, kind: "exchange", currency: "USD", ...a }] });
  const cash = (symbol, quantity) => ({ asset: { symbol, name: symbol, asset_class: "cash", currency: symbol, price_source: "binance" }, quantity, provider_price: 1, provider_price_currency: symbol });
  for (let n = 0; n < 2; n++) await sync("binance", "Binance", { holdings: [cash("EUR", 50), cash("BGN", 1955.83)] });
  check("a platform's cash in leva joins its euros", await held("Binance"), [["EUR", 1050, null, null, 1, "EUR", 1050, "EUR"]]);
  const broker = { kind: "broker", currency: "BGN", balance: { amount: 391.17, currency: "BGN" },
    holdings: [{ asset: { symbol: "SGH", name: "Sirma", asset_class: "stock", currency: "BGN", price_source: "provider" }, quantity: 10, avg_cost: 19.5583, cost_currency: "BGN",
      provider_price: 39.1166, provider_price_currency: "BGN", provider_value: 391.17, provider_value_currency: "BGN" }],
    income: [{ external_id: "d1", kind: "dividend", amount: 19.56, currency: "BGN", paid_at: "2025-12-10", symbol: "SGH" }] };
  for (let n = 0; n < 2; n++) await sync("ibkr", "IBKR", broker);
  check("its positions", await held("IBKR"), [["SGH", 10, 10, "EUR", 20, "EUR", 200, "EUR"]]);
  const a = (await db.finance("accounts.list")).items.find((x) => x.platform === "IBKR");
  check("its cash", [a.currency, Number(a.balance), a.balance_currency], ["EUR", 200, "EUR"]);
  check("its dividend, once", (await db.finance("portfolio.income", { from: "2025-01-01" })).items.map((x) => [Number(x.amount), x.currency]), [[10, "EUR"]]);
  check("its price", await db.one("SELECT p.price::float8 AS price, p.currency, h.close::float8 AS close, h.currency AS cur FROM prices_latest p JOIN price_history h USING (asset_id) JOIN assets a ON a.id = asset_id WHERE a.symbol = 'SGH'"),
    { price: 20, currency: "EUR", close: 20, cur: "EUR" });
}

// A bank that lists its payments of 2025 in leva, and one day in euros, under other ids.
{
  const tx = (external_id, booked_at, amount, description, more = {}) => ({ external_id, booked_at, amount, description, direction_known: true, ...leva, ...more });
  const store = (transactions, more = {}) => db.internal("sync.store", { provider: "enable_banking", connection: { external_id: "consent", name: "Tokuda", institution: "Tokuda" },
    accounts: [{ external_id: "uid", name: "Tokuda", kind: "bank", currency: "EUR", iban: "BG11CREX93000000008888", complete_from: "2025-11-01", sync_version: 2, transactions, ...more }] });
  const old = [tx("a", "2025-12-01", -195.58, "RENT"), tx("b", "2025-12-02", -1, "METRO"), tx("c", "2025-12-02", -0.99, "METRO"), tx("d", "2025-12-03", -39.12, "GYM"), tx("e", "2025-12-04", 1955.83, "SALARY"), tx("f", "2026-01-05", -7, "TEA", { currency: "EUR" })];
  await store(old);
  const id = (await db.one("SELECT id FROM accounts WHERE external_id = 'uid'")).id;
  const find = async (text) => (await list(id)).find((t) => t.description === text);
  const ids = async () => (await list(id)).map((t) => t.id).sort((x, y) => x - y);
  const { items: cats } = await db.finance("categories.list");
  const rent = await find("RENT");
  await db.finance("transactions.set_category", { id: rent.id, category_id: cats.find((c) => c.kind === "expense").id, note: "Flat" });
  await db.finance("transactions.update", { id: (await find("SALARY")).id, amount: 900 });
  await db.finance("transactions.delete", { id: (await find("GYM")).id });
  const want = ["2025-12-01 -100 EUR RENT", "2025-12-02 -0.51 EUR METRO", "2025-12-02 -0.51 EUR METRO", "2025-12-04 900 EUR SALARY", "2026-01-05 -7 EUR TEA"], before = await ids();
  check("payments of a bank in leva", await texts(id), want);
  await store(old);
  check("the same list again changes nothing", [await texts(id), await ids()], [want, before]);
  const euros = [["a2", -100], ["b2", -0.51], ["c2", -0.51], ["d2", -20], ["e2", 1000], ["f", -7]].map(([ext, amount], n) => ({ ...old[n], external_id: ext, amount, currency: "EUR" }));
  await store(euros);
  check("nor does the list in euros", [await texts(id), await ids(), (await find("RENT")).note], [want, before, "Flat"]);
  await store(old);
  check("nor going back to leva", [await texts(id), await ids()], [want, before]);

  // Its account in leva, and the same one after the bank connected it anew in euros.
  await store([], { currency: "BGN", balance: { amount: 1955.83, currency: "BGN" } });
  check("an account in leva is one in euros", [(await account(db, id)).currency, await balance(db, id), (await account(db, id)).balance_currency], ["EUR", 1000, "EUR"]);
  await db.internal("sync.store", { provider: "enable_banking", connection: { external_id: "consent 2", name: "Tokuda", institution: "Tokuda" },
    accounts: [{ external_id: "uid 2", name: "Tokuda", kind: "bank", currency: "BGN", iban: "BG11CREX93000000008888", transactions: [] }] });
  check("that keeps its history", [(await db.one("SELECT id FROM accounts WHERE external_id = 'uid 2'")).id, (await ids()).length], [id, 5]);
}

// Typed, or sent by a tool: refused everywhere.
{
  const car = (await db.finance("vehicles.upsert", { name: "Car" })).item.id, home = (await db.finance("properties.upsert", { name: "Home" })).item.id;
  const btc = (await db.finance("portfolio.manual_upsert", { asset: { symbol: "BTC", asset_class: "crypto", price_source: "coingecko" }, quantity: 1 })).item.asset_id;
  const own = (await db.finance("portfolio.manual_upsert", { asset: { symbol: "WINE", asset_class: "other" }, quantity: 1 })).item.asset_id;
  const writers = {
    "accounts.add": { name: "X", kind: "bank", balance: 100 }, "transactions.add": { amount: -100, description: "Dinner" },
    "income.upsert": { name: "Salary", amount: 100 }, "expenses.upsert": { name: "Rent", amount: 100 }, "recurring.upsert": { name: "Fund", platform: "X", amount: 100, day_of_month: 5 },
    "goals.upsert": { name: "Trip", target_amount: 100 }, "vehicles.upsert": { name: "Car 2", monthly_budget: 100 }, "vehicles.cost_upsert": { vehicle_id: car, kind: "fuel", amount: 100, spent_at: "2026-12-01" },
    "properties.upsert": { name: "Home 2", monthly_budget: 100 }, "properties.cost_upsert": { property_id: home, kind: "repair", amount: 100, spent_at: "2026-12-01" },
    "assets.upsert": { symbol: "NEW", name: "New", asset_class: "other" }, "assets.set_price": { asset_id: own, price: 100 }, "alerts.upsert": { kind: "price_above", threshold: 100, symbol: "NEW", asset_class: "other" },
    "markets.watch_add": { symbol: "NEW", asset_class: "other" }, "portfolio.manual_upsert": { symbol: "NEW", asset_class: "other", quantity: 1 },
  };
  const all = "SELECT (SELECT count(*) FROM assets)::int + (SELECT count(*) FROM transactions)::int + (SELECT count(*) FROM accounts)::int AS n", before = (await db.one(all)).n;
  for (const [method, params] of Object.entries(writers)) {
    check(`${method} refuses leva`, await db.failsWith(method, { ...params, currency: "BGN" }), "use_euro");
  }
  for (const [what, params] of [["cost", { asset_id: btc, quantity: 1, avg_cost: 100, cost_currency: "bgn" }], ["price", { asset_id: btc, quantity: 1, price: 100, price_currency: "BGN" }],
    ["price of an own asset", { asset_id: own, quantity: 1, price: 100, price_currency: "BGN" }], ["price in the cost's currency", { asset_id: btc, quantity: 1, price: 100, cost_currency: "BGN" }],
    ["asset in leva", { asset: { symbol: "WINE", asset_class: "other", currency: "BGN" }, quantity: 1, price: 100 }], ["cash", { asset: { symbol: "BGN", asset_class: "cash" }, quantity: 100 }]]) {
    check(`a holding's ${what} too`, await db.failsWith("portfolio.manual_upsert", params), "use_euro");
  }
  check("and what the assistant proposes", await db.failsWith("assistant.propose", { method: "transactions.add", params: { amount: -100, description: "Dinner", currency: "BGN" } }), "use_euro");
  check("nothing was stored", (await db.one(all)).n, before);
}

// The rate is fixed: it needs no row, and no feed or older version changes it.
{
  const facts = () => db.one("SELECT api.to_eur(1955.83, 'BGN')::float8 AS eur, round(api.to_currency(1000, 'EUR', 'USD') / api.to_currency(1955.83, 'BGN', 'USD'), 8)::float8 AS usd, (SELECT count(*)::int FROM fx_rates WHERE currency = 'BGN') AS rows");
  const want = { eur: 1000, usd: 1, rows: 0 };
  await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { BGN: 1.9, USD: 1.2 }, prices: [] })]);
  check("whatever a feed says", await facts(), want);
  await asAdmin(db, () => db.one("INSERT INTO fx_rates (currency, per_eur) VALUES ('BGN', 1.9) RETURNING 1")); // as 0.1.2 stored it
  await restart(db);
  check("or 0.1.2 left there", await facts(), want);
  check("no amount is written in leva", await db.one("SELECT api.fmt_money(5, 'BGN') AS s"), { s: "5.00 BGN" });
}

finish("leva");
