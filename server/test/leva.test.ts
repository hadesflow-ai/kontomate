/**
 * Bulgaria has used the euro since 2026. What version 0.1.2 stored in leva (its own SQL, from the git tag) is in euros
 * after the update: the same balances, totals and payments, nothing twice at the next sync or import, and all of it also
 * after going back to 0.1.2 for a while. Run: npm run test:server -- leva
 */
import { createHash } from "node:crypto";
import { check, done } from "./harness";
import { folder, same, type Row, type Version } from "./old-version";

const BGN = { currency: "BGN" };
const file = (name: string) => [{ sha256: createHash("sha256").update(name).digest("hex"), name, rows: 1 }];
const row = (date: string, amount: number, description: string, more: Row = BGN) => ({ date, amount, description, ...more });
const imp = async (db: Version, name: string, p: Row) => (await db.finance("transactions.import", { files: file(name), ...p })) as { account_id: number; inserted: number };
const items = async (db: Version, method: string, p: Row = {}) => ((await db.finance(method, p)) as { items: Row[] }).items;
const id = async (db: Version, method: string, p: Row) => ((await db.finance(method, p)) as { item: { id: number } }).item.id;
const euros = async (db: Version) => Object.fromEntries((await items(db, "accounts.list")).map((a) => [a.id, Number(a.balance_eur)]));

/** The same numbers to a cent, everything else exactly. */
const near = (a: unknown, b: unknown): boolean => typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 0.0101
  : a && b && typeof a === "object" && typeof b === "object" ? Object.keys({ ...a, ...b }).every((k) => near((a as Row)[k], (b as Row)[k])) : a === b;

/** Only what differs, for a failure's message. */
const differ = (a: Row, b: Row): Row => Object.fromEntries(Object.keys({ ...a, ...b }).filter((k) => !near(a[k], b[k])).map((k) => [k, a[k] && b[k] && typeof a[k] === "object" ? differ(a[k] as Row, b[k] as Row) : [a[k], b[k]]]));

/** What the user reads: balances, net worth, budget, plan, positions, cars and homes. */
async function totals(db: Version) {
  const overview = (await db.finance("dashboard.overview")) as { net_worth: Row };
  const month = async (m: string) => {
    const b = (await db.finance("budget.month", { month: m })) as { totals: Row; categories: Row[]; plan: Row };
    return { in: b.totals.income_eur, out: b.totals.expenses_eur, categories: Object.fromEntries(b.categories.filter((c) => Number(c.count)).map((c) => [c.name, c.spent_eur])), plan: b.plan };
  };
  const sum = async (what: string) => Object.fromEntries((await db.all<{ k: string; v: number }>(`SELECT k, sum(v)::float8 AS v FROM (${what}) x GROUP BY k ORDER BY k`)).map((r) => [r.k, r.v]));
  return {
    accounts: await euros(db), worth: ["total_eur", "cash_eur", "investments_eur"].map((k) => overview.net_worth[k]),
    months: { nov: await month("2025-11"), dec: await month("2025-12"), jan: await month("2026-01") },
    values: await sum("SELECT platform AS k, value_eur AS v FROM api.v_positions"), costs: await sum("SELECT platform AS k, cost_eur AS v FROM api.v_positions WHERE cost_eur IS NOT NULL"),
    income: await sum("SELECT kind AS k, api.to_eur(amount, currency) AS v FROM investment_income"), bought: await sum("SELECT platform AS k, api.to_eur(total, currency) AS v FROM purchases"),
    car: await sum("SELECT kind AS k, api.to_eur(amount, currency) AS v FROM vehicle_costs"), home: await sum("SELECT kind AS k, api.to_eur(amount, currency) AS v FROM property_costs"),
    history: await sum("SELECT as_of::text AS k, api.to_eur(amount, currency) AS v FROM balance_snapshots"),
  };
}
/** Everything about a payment except its amount. */
const payments = (db: Version) => db.all(`SELECT id, account_id, external_id, booked_at::text AS day, description, counterparty, category_id, category_source, note, transfer_peer_id, import_id
  FROM transactions ORDER BY id`);
/** Where leva are left: table.column → rows. */
async function leva(db: Version) {
  const found: Row = {};
  for (const { t, c } of await db.all<{ t: string; c: string }>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND (column_name LIKE '%currency%' OR (table_name, column_name) = ('assets', 'symbol')) ORDER BY 1, 2`)) {
    const n = (await db.all<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE ${c} IN ('BGN', 'ЛВ.')`))[0].n;
    if (n) found[`${t}.${c}`] = n;
  }
  return found;
}
/** Amounts whose rows or neighbours were in leva. */
async function amounts(db: Version) {
  const v = async (sql: string) => (await db.all<{ v: unknown }>(`SELECT (${sql}) AS v`))[0].v;
  const one = async (sql: string) => Number(await v(sql));
  return {
    limits: [await one("SELECT low_balance_threshold FROM accounts WHERE low_balance_threshold IS NOT NULL"), await one("SELECT threshold FROM alert_rules WHERE kind = 'low_balance'"), await one("SELECT threshold FROM alert_rules WHERE kind = 'price_above'")],
    plan: [await one("SELECT amount FROM planned_expenses"), await one("SELECT amount FROM income_sources")],
    fund: [await one("SELECT amount FROM recurring_investments"), await v("SELECT currency FROM recurring_investments"), await v("SELECT jsonb_agg(amount ORDER BY period) FROM recurring_investment_log"), await one("SELECT params->>'amount' FROM assistant_actions")],
    car: [await one("SELECT monthly_budget FROM vehicles"), await one("SELECT amount FROM vehicle_costs"), await one("SELECT amount FROM vehicle_reminders")],
    home: [await one("SELECT monthly_budget FROM properties"), await one("SELECT amount FROM property_costs"), await one("SELECT amount FROM property_reminders")],
    goal: [await one("SELECT target_amount FROM goals"), await one("SELECT manual_current FROM goals")],
    gym: [await one("SELECT avg_amount FROM detected_subscriptions"), await one("SELECT last_amount FROM detected_subscriptions"), await one("SELECT prev_amount FROM detected_subscriptions")],
    wine: [await one("SELECT price FROM prices_latest JOIN assets a ON a.id = asset_id WHERE a.symbol = 'WINE'"), await one("SELECT close FROM price_history JOIN assets a ON a.id = asset_id WHERE a.symbol = 'WINE'"),
      await one("SELECT avg_cost FROM holdings JOIN assets a ON a.id = asset_id WHERE a.symbol = 'WINE'")],
  };
}
/** Positions of the platforms and the imported file: platform, symbol, quantity, cost and price per unit. */
const held = async (db: Version) => (await db.all<{ s: string }>(`SELECT concat_ws(' ', platform, symbol, quantity::float8, coalesce(avg_cost::float8::text, 'null'), price::float8) AS s FROM api.v_positions
  WHERE provider <> 'manual' AND platform <> 'Tavex' ORDER BY 1`)).map((r) => r.s);
/** An account's payments, oldest first. */
const texts = async (db: Version, account_id: number) => (await db.all<{ s: string }>("SELECT concat_ws(' ', booked_at, amount::float8, description) AS s FROM transactions WHERE account_id = $1 ORDER BY booked_at, id", [account_id])).map((r) => r.s);
/** Every row of every table, to see that a second start changes nothing. */
async function dump(db: Version) {
  const all: Row = {};
  for (const { t } of await db.all<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'app_settings' ORDER BY 1")) {
    all[t] = await db.all(`SELECT to_jsonb(x) AS r FROM ${t} x ORDER BY 1`);
  }
  return JSON.stringify(all);
}

// A bank that lists its payments of 2025 in leva or, converted, in euros; each version stores them under its own ids.
type Pay = [id: string, day: string, leva: number, euros: number, text: string];
const PAYS: Pay[] = [["b1", "2025-12-01", -195.58, -100, "RENT"], ["b2", "2025-12-02", -1, -0.51, "METRO"], ["b3", "2025-12-02", -0.99, -0.51, "METRO"], ["b4", "2025-12-05", 1955.83, 1000, "SALARY"]];
const bank = (list: Pay[], how: { now: boolean; euro?: boolean }) => ({
  provider: "enable_banking", connection: { external_id: "s1", name: "Tokuda", institution: "Tokuda", country: "BG", consent_expires_at: "2027-03-01T00:00:00Z" },
  accounts: [{
    external_id: "u1", name: "Tokuda", kind: "bank", currency: how.euro ? "EUR" : "BGN", iban: "BG11CREX93000000008888",
    balance: how.euro ? { amount: 2000, currency: "EUR" } : { amount: 3911.66, currency: "BGN" }, ...(how.now && { sync_version: 2, complete_from: "2025-11-01" }),
    transactions: list.map(([ref, booked_at, lev, eur, description]) => ({ booked_at, description, is_pending: false, amount: how.euro ? eur : lev, currency: how.euro ? "EUR" : "BGN",
      ...(how.now ? { external_id: `e-${ref}${how.euro ? "-eur" : ""}`, old_ids: [ref], direction_known: true } : { external_id: ref }) })),
  }],
});
const cash = (symbol: string, quantity: number) => ({ asset: { symbol, name: symbol, asset_class: "cash", currency: symbol, price_source: "binance" }, quantity, provider_price: 1, provider_price_currency: symbol });
const binance = { provider: "binance", connection: { external_id: "default", name: "Binance" }, accounts: [{ external_id: "spot", name: "Binance", kind: "exchange", currency: "USD", holdings: [cash("EUR", 50), cash("BGN", 1955.83)] }] };
const broker = { provider: "ibkr", connection: { external_id: "default", name: "IBKR" }, accounts: [{ external_id: "U1", name: "IBKR", kind: "broker", currency: "BGN", balance: { amount: 391.17, currency: "BGN" },
  holdings: [{ asset: { symbol: "SGH", name: "Sirma", asset_class: "stock", currency: "BGN", price_source: "provider" }, quantity: 10, avg_cost: 19.5583, provider_price: 39.1166, provider_price_currency: "BGN", provider_value: 391.17, provider_value_currency: "BGN" }],
  income: [{ external_id: "d1", kind: "dividend", amount: 19.56, currency: "BGN", paid_at: "2025-12-10", symbol: "SGH" }] }] };

const DSK = { bank: "DSK", name: "Current (BGN)", kind: "bank", currency: "BGN", iban: "BG11STSA93000000001234" };
// 1.00 and 0.99 leva are both 0.51 euros. Rounding every ride adds up to four cents.
const DECEMBER = [...Array.from({ length: 30 }, (_, d) => row(`2025-12-${String(d + 1).padStart(2, "0")}`, -1, "METRO")), row("2025-12-02", -0.99, "METRO"),
  row("2025-12-15", -195.58, "Transfer to savings"), row("2025-12-28", -1000, "RENT")];
const inEuros = DECEMBER.map((r) => row(r.date, Number((r.amount / 1.95583).toFixed(2)), r.description, { currency: "EUR" }));

const { now, old } = folder("leva");
let current: number, savings = 0, fund: number, car: number, home: number, wine: number;

// 0.1.2, with leva wherever an amount can be.
{
  const db = await old();
  current = (await imp(db, "nov.pdf", { new_account: DSK, rows: [row("2025-11-28", -1000, "RENT"), row("2025-11-30", 3911.66, "SALARY")], closing_balance: { amount: 1955.83 } })).account_id;
  await imp(db, "dec.pdf", { account_id: current, rows: DECEMBER });
  savings = (await imp(db, "savings.pdf", { new_account: { ...DSK, name: "Savings", iban: null }, rows: [row("2025-12-15", 195.58, "Transfer from current")], closing_balance: { amount: 977.92 } })).account_id;
  const euro = (await imp(db, "euro.pdf", { new_account: { ...DSK, name: "Savings", iban: null, currency: "EUR" }, rows: [row("2026-01-05", -20, "SHOES", { currency: "EUR" })], closing_balance: { amount: 300 } })).account_id;
  // Leva in an account in euros, once as the AI read them from the file. 0.1.2 takes them off the balance as if they were euros.
  await imp(db, "old.pdf", { account_id: euro, rows: [row("2025-09-10", -58.67, "BOOKS", { currency: "лв." })] });
  await imp(db, "feb.pdf", { account_id: euro, rows: [row("2026-02-01", -39.12, "GIFT")] });
  await db.internal("sync.store", bank(PAYS, { now: false }));
  await db.internal("sync.store", binance);
  await db.internal("sync.store", broker);

  const rent = (await items(db, "transactions.list", { account_id: current, from: "2025-11-01", to: "2025-11-30" })).find((t) => t.description === "RENT")!, cats = await items(db, "categories.list");
  await db.finance("transactions.set_category", { id: rent.id, category_id: cats.find((c) => c.kind === "expense")!.id, note: "Flat" });
  const [out, back] = (await db.all<{ id: number }>("SELECT id FROM transactions WHERE description LIKE 'Transfer%' ORDER BY amount")).map((r) => r.id);
  await db.finance("transfers.link", { out_id: out, in_id: back });
  await db.finance("accounts.update", { id: current, low_balance_threshold: 195.58 });
  await db.finance("alerts.upsert", { kind: "low_balance", account_id: current, threshold: 391.17 });

  await db.finance("income.upsert", { name: "Salary", amount: 3911.66, frequency: "monthly", ...BGN });
  await db.finance("expenses.upsert", { name: "Insurance", amount: 1173.5, frequency: "yearly", ...BGN });
  fund = await id(db, "recurring.upsert", { name: "Fund", platform: "Karoll", day_of_month: 5, amount: 97.79, ...BGN });
  for (const period of ["2025-11", "2025-12"]) await db.finance("recurring.mark_done", { id: fund, period });
  await db.finance("assistant.propose", { method: "recurring.mark_done", params: { id: fund, period: "2026-12", amount: 97.79 } });
  car = await id(db, "vehicles.upsert", { name: "Car", monthly_budget: 195.58, ...BGN });
  await db.finance("vehicles.cost_upsert", { vehicle_id: car, kind: "fuel", amount: 97.79, spent_at: "2025-12-03", ...BGN });
  await db.finance("vehicles.reminder_upsert", { vehicle_id: car, kind: "insurance", due_date: "2027-01-10", amount: 586.75 });
  home = await id(db, "properties.upsert", { name: "Home", monthly_budget: 391.17, ...BGN });
  await db.finance("properties.cost_upsert", { property_id: home, kind: "repair", amount: 19.56, spent_at: "2025-12-03", ...BGN });
  await db.finance("properties.reminder_upsert", { property_id: home, kind: "tax", due_date: "2027-01-10", amount: 97.79 });

  await db.finance("portfolio.import_holdings", { platform: "Karoll", files: file("positions.csv"), rows: [{ symbol: "SFA", name: "Sopharma", asset_class: "stock", quantity: 100, avg_cost: 5, price: 9.77915, ...BGN },
    { symbol: "BGN", name: "Cash", asset_class: "cash", quantity: 391.17, price: 1, ...BGN }] });
  await db.finance("portfolio.record_purchases", { platform: "Tavex", files: file("order.pdf"), rows: [{ date: "2025-12-01", ref: "A1", symbol: "XAU", asset_class: "gold", quantity: 2, total: 195.58, ...BGN }] });
  wine = Number(((await db.finance("portfolio.manual_upsert", { asset: { symbol: "WINE", asset_class: "other", ...BGN }, quantity: 10, avg_cost: 19.5583, cost_currency: "BGN" })) as { item: Row }).item.asset_id);
  await db.finance("assets.set_price", { asset_id: wine, price: 19.5583, ...BGN });
  await db.finance("alerts.upsert", { kind: "price_above", asset_id: wine, threshold: 39.1166 });
  // What its pages don't make themselves: a goal and a subscription in leva.
  await db.all("INSERT INTO goals (name, target_amount, manual_current, currency, metric) VALUES ('Trip', 1955.83, 195.58, 'BGN', 'manual')");
  await db.all("INSERT INTO detected_subscriptions (merchant_key, display_name, avg_amount, last_amount, prev_amount, currency, charges, first_seen, last_seen) VALUES ('gym', 'Gym', 39.12, 39.12, 29.34, 'BGN', 5, '2025-08-01', '2025-12-01')");
  const everywhere = Object.keys(await leva(db)), columns = (await db.all<{ c: string }>("SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%currency%' AND table_name NOT LIKE 'v\\_%'")).map((r) => r.c);
  same("0.1.2 has leva wherever an amount can be", columns.filter((c) => !everywhere.includes(c)), []);

  const before = await totals(db), rows = await payments(db);
  check("its numbers are the ones it shows", before.accounts[current] === 372.86 && before.accounts[euro] === 260.88 && Number(before.worth[0]) > 5000, before);
  await db.close();

  // The update.
  const next = await now();
  same("nothing is in leva any more", await leva(next), {});
  const after = await totals(next);
  same("leva in an account in euros are taken off as the euros they are", [after.accounts[euro], await texts(next, euro)], [280, ["2025-09-10 -30 BOOKS", "2026-01-05 -20 SHOES", "2026-02-01 -20 GIFT"]]);
  before.accounts[euro] = 280;
  before.worth = before.worth.map((v, i) => (i < 2 ? Number(v) + 19.12 : v));
  for (const day in before.history) before.history[day] += 19.12;
  same("balances, net worth, budget and plan are the same", differ(before, after), {});
  same("payments keep their ids, categories, notes, transfers and files", await payments(next), rows);
  same("each amount in euros, also those in the currency of something else", await amounts(next), {
    limits: [100, 200, 20], plan: [600, 2000], fund: [50, "EUR", [50, 50], 50], car: [100, 50, 300], home: [200, 10, 50], goal: [1000, 100], gym: [20, 20, 15], wine: [10, 10, 10],
  });
  same("positions, and cash in leva as euros", await held(next), ["Binance EUR 1050 null 1", "IBKR SGH 10 10 20", "Karoll EUR 200 null 1", "Karoll SFA 100 2.55645941 5"]);
  same("names say euro, and tell two accounts apart", (await items(next, "accounts.list")).filter((a) => a.provider === "import").map((a) => a.name), ["Current (EUR)", "Savings", "Savings 2"]);

  const once = await dump(next);
  await next.asOwner("DELETE FROM app_settings WHERE key = 'schema_applied'"); // the next start runs everything again
  await next.close();
  const again = await now();
  check("a second time changes nothing", (await dump(again)) === once, "a row differs");
  // Thirty rides, each rounded to cents, make four cents: the known balance took them, so the next payment counts on from the same balance.
  await imp(again, "jan.pdf", { account_id: current, rows: [row("2026-01-02", -10, "SHOP", { currency: "EUR" })] });
  same("the next statement counts on from the same balance", (await euros(again))[current], 362.86);
  // This version reads one payment of the bank before the user goes back: it has another id by then.
  const { accounts: [part], ...rest } = bank(PAYS.slice(0, 1), { now: true });
  await again.internal("sync.store", { ...rest, accounts: [{ ...part, sync_version: undefined, complete_from: undefined }] });
  await again.close();
}

// Back to 0.1.2 for a while: its bank and platforms are read again in leva, a longer statement comes in with other texts,
// and what is there in euros is typed over in leva.
const longer = [...DECEMBER.map((r) => ({ ...r, description: `${r.description} BG` })), row("2025-12-30", -19.56, "TAXI")];
{
  const db = await old();
  await db.internal("sync.store", bank([...PAYS, ["b5", "2025-12-09", -39.12, -20, "GYM"]], { now: false }));
  await db.internal("sync.store", binance);
  await db.internal("sync.store", broker);
  await imp(db, "dec again.pdf", { account_id: current, rows: longer, closing_balance: { amount: 709.7 } });
  await db.finance("transactions.add", { amount: -19.56, description: "BAKERY", booked_at: "2025-12-31", ...BGN });
  await db.finance("recurring.upsert", { id: fund, name: "Fund", platform: "Karoll", day_of_month: 5, amount: 117.35, ...BGN });
  await db.finance("vehicles.upsert", { id: car, name: "Car", monthly_budget: 293.37, ...BGN });
  await db.finance("properties.upsert", { id: home, name: "Home", monthly_budget: 488.96, ...BGN });
  await db.finance("assets.set_price", { asset_id: wine, price: 29.33745, ...BGN });
  await db.close();
}
{
  const db = await now();
  same("back in this version nothing is in leva", await leva(db), {});
  same("amounts once in euros stay as they are", await amounts(db), {
    limits: [100, 200, 20], plan: [600, 2000], fund: [60, "EUR", [50, 50], 50], car: [150, 50, 300], home: [250, 10, 50], goal: [1000, 100], gym: [20, 20, 15], wine: [15, 15, 10],
  });
  same("positions too", await held(db), ["Binance EUR 1050 null 1", "IBKR SGH 10 10 20", "Karoll EUR 200 null 1", "Karoll SFA 100 2.55645941 5"]);
  same("the longer statement added its one new payment", [(await texts(db, current)).length, (await texts(db, current)).slice(-2)], [37, ["2025-12-30 -10 TAXI", "2026-01-02 -10 SHOP"]]);
  same("and its balance", (await euros(db))[current], 352.86);

  // Then the bank's list and the statements, in leva and in euros.
  const tokuda = Number((await db.all<{ id: number }>("SELECT id FROM accounts WHERE external_id = 'u1'"))[0].id);
  const want = ["2025-12-01 -100 RENT", "2025-12-02 -0.51 METRO", "2025-12-02 -0.51 METRO", "2025-12-05 1000 SALARY", "2025-12-09 -20 GYM"];
  const all: Pay[] = [...PAYS, ["b5", "2025-12-09", -39.12, -20, "GYM"]];
  for (const euro of [false, true, true, false]) await db.internal("sync.store", bank(all, { now: true, euro }));
  same("the bank's payments are there once", await texts(db, tokuda), want);
  same("with its balance", (await euros(db))[tokuda], 2000);
  for (const [name, rows] of Object.entries({ "in leva": DECEMBER, "in euros": inEuros, longer })) {
    same(`a statement ${name} adds nothing`, (await imp(db, `later ${name}.pdf`, { account_id: current, rows })).inserted, 0);
  }
  same("nor for a new account with its IBAN", (({ account_id, inserted }) => [account_id, inserted])(await imp(db, "new.pdf", { new_account: DSK, rows: DECEMBER })), [current, 0]);
  await db.close();
}
done();
