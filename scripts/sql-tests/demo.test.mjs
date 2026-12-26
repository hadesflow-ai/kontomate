// Removing the demo data, "delete everything", the export and the fixed BGN rate.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";
import { restart } from "./restart.mjs";

const GROCERIES = "Храна и супермаркет", FOOD = "Ресторанти и кафе", TRANSPORT = "Транспорт и гориво";
const count = async (db, table) => (await db.one(`SELECT count(*)::int AS n FROM ${table}`)).n;
const limits = async (db) => Object.fromEntries((await db.finance("categories.list")).items.filter((c) => c.monthly_budget).map((c) => [c.name, c.monthly_budget]));
async function limit(db, name, monthly_budget) {
  const c = (await db.finance("categories.list")).items.find((x) => x.name === name);
  await db.finance("categories.upsert", { id: c.id, name, kind: c.kind, monthly_budget });
}
const accounts = async (db) => (await db.finance("accounts.list")).items;
const cash = async (db) => (await accounts(db)).find((a) => a.name === "Пари в брой");
const daily = async (db) => { for (const job of ["net_worth_snapshot", "detect_subscriptions", "alerts"]) await db.one(`SELECT api.job_${job}()`); };

// 1. The demo is loaded on 10 December, the app runs for five days, then the owner removes it and starts with real money.
for (const old of [false, true]) {
  const what = old ? "loaded by 0.1.2" : "loaded now";
  at("2026-12-10T12:00:00Z");
  const db = await openTestDb();
  await limit(db, FOOD, 99); // set before the demo came
  await db.finance("demo.load");
  if (old) { // 0.1.2 kept neither the demo's limits nor what kind of charge it is and who pays it
    await db.one("UPDATE user_settings SET value = value - 'limits' WHERE key = 'demo_data' RETURNING key");
    await db.one("WITH u AS (UPDATE detected_subscriptions SET kind = NULL, account_id = NULL RETURNING 1) SELECT count(*) FROM u");
  }
  await daily(db);
  const { items: [hidden] } = await db.finance("subscriptions.list");
  await db.finance("subscriptions.update", { id: hidden.id, status: "ignored" });
  await limit(db, GROCERIES, 777); // while it was there
  await db.finance("goals.upsert", { name: "My own goal", target_amount: 1000, metric: "cash" });
  for (const d of [11, 12, 13, 14, 15]) { at(`2026-12-${d}T12:00:00Z`); await daily(db); }
  await db.finance("demo.clear");
  check(`demo ${what}: nothing is left`, Object.fromEntries(await Promise.all(["transactions", "detected_subscriptions", "notifications", "net_worth_snapshots", "monthly_reports",
    "vehicle_reminders", "property_costs"].map(async (t) => [t, await count(db, t)]))), { transactions: 0, detected_subscriptions: 0, notifications: 0, net_worth_snapshots: 0, monthly_reports: 0, vehicle_reminders: 0, property_costs: 0 });
  check(`demo ${what}: the owner's own goal and limits stay`, [(await db.finance("goals.list")).items.map((g) => g.name), await limits(db)], [["My own goal"], { [GROCERIES]: 777, [FOOD]: 99 }]);

  await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', 'Bank', 'Bank') RETURNING id),
    a AS (INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', 'Bank', 'bank', 'EUR' FROM c RETURNING id)
    INSERT INTO balance_snapshots (account_id, as_of, amount, currency) SELECT id, '2026-12-15', 5000, 'EUR' FROM a RETURNING amount`);
  await daily(db);
  at("2027-01-14T12:00:00Z");
  await daily(db);
  const o = await db.finance("dashboard.overview");
  check(`demo ${what}: a month later nothing has "changed"`, [o.net_worth.total_eur, o.change_30d_eur], [5000, 0]);
  check(`demo ${what}: no subscriptions from it`, (await db.finance("subscriptions.list")).monthly_total_eur, 0);
}

// 2. The demo's bank accounts work like the owner's own: a payment typed in moves the balance.
{
  at("2026-12-10T12:00:00Z");
  const db = await openTestDb();
  await db.finance("demo.load");
  const bank = async () => (await accounts(db)).filter((a) => ["bank", "credit_card"].includes(a.kind));
  const balances = async () => (await bank()).map((a) => a.balance).sort((a, b) => a - b);
  check("the demo's balances", await balances(), [-245.9, 3240.55, 8500]);
  for (const a of await bank()) await db.finance("transactions.add", { account_id: a.id, amount: -10.55, description: "Lunch" });
  check("a payment typed into each of them moves it", await balances(), [-256.45, 3230, 8489.45]);
}

// 3. "Delete everything" while the demo is loaded
{
  at("2026-12-10T12:00:00Z");
  const db = await openTestDb();
  await db.finance("demo.load");
  await db.finance("accounts.set_balance", { id: (await cash(db)).id, amount: 500 });
  await db.finance("accounts.update", { id: (await cash(db)).id, low_balance_threshold: 50 });
  await db.finance("portfolio.manual_upsert", { asset: { symbol: "HOUSEFUND", name: "My fund", asset_class: "fund" }, quantity: 1, price: 10, price_currency: "EUR" });
  await db.finance("assistant.propose", { method: "transactions.add", params: { booked_at: "2026-12-10", amount: -5, description: "Coffee with Ann" } });
  for (const a of (await db.finance("alerts.list")).items) await db.finance("alerts.delete", { id: a.id });
  check("without the word nothing is deleted", [await db.internal("data.delete_all").catch((e) => e.message), (await count(db, "transactions")) > 0], ["confirm_delete", true]);
  await db.finance("settings.set", { key: "own_names", value: ["Ann Example"] });
  const row = await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('enable_banking', 'b', 'Bank') RETURNING id),
    a AS (INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', 'Bank EUR', 'bank', 'EUR' FROM c RETURNING id)
    INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description) SELECT id, 'b-1', '2026-12-09', -5, 'EUR', 'Shop' FROM a RETURNING id`);
  await db.finance("transactions.delete", { id: row.id });
  check("a deleted bank row leaves its mark", await count(db, "deleted_transactions"), 1);
  await db.internal("data.delete_all", { confirm: "ИЗТРИЙ" });
  const left = [];
  for (const table of (await db.one("SELECT api.user_tables() AS list")).list) if (await count(db, table)) left.push(table);
  check("only an empty account is left: cash, manual assets, categories and the default alerts", left.sort(), ["accounts", "alert_rules", "categories", "connections"]);
  check("it takes what the assistant proposed and the owner's own assets", [await count(db, "assistant_actions"), await count(db, "assets WHERE owner_user_id IS NOT NULL")], [0, 0]);
  check("the two alerts every account starts with are back", (await db.finance("alerts.list")).items.map((a) => [a.kind, Number(a.threshold)]).sort(), [["budget_exceeded", 100], ["large_expense", 300]]);
  check("the demo is forgotten and can be loaded again", await db.finance("demo.status"), { loaded: false, can_load: true });
  await limit(db, GROCERIES, 350);
  const coffee = { amount: -5, description: "Coffee" };
  await db.finance("transactions.add", coffee);
  const fresh = await openTestDb();
  await fresh.finance("transactions.add", coffee);
  const start = ({ balance, anchor_amount, low_balance_threshold }) => ({ balance, anchor_amount, low_balance_threshold });
  check("cash starts as in a new account: the next entry doesn't bring the old balance back", start(await cash(db)), start(await cash(fresh)));
  check("so removing it can't touch the new limits", [await db.failsWith("demo.clear"), await limits(db)], ["demo_not_loaded", { [GROCERIES]: 350 }]);
}

// 4. Clearing the chat, and the export
{
  const db = await openTestDb();
  await db.finance("assistant.propose", { method: "transactions.add", params: { booked_at: "2026-12-10", amount: -5, description: "Coffee with Ann" } });
  const data = await db.finance("data.export");
  const part = (table, skip = 0) => db.finance("data.export", { table, skip });
  check("the export has every table with the owner's data", ["user_settings", ...data.tables], (await db.one("SELECT api.user_tables() AS t")).t);
  check("and what is in it", [(await part("assistant_actions")).length, await part("cost_targets"), (await part("categories")).length > 10, "settings" in data, "assets" in data], [1, [], true, true, true]);
  check("a table in parts, without gaps", (await part("categories")).slice(4), await part("categories", 4));
  await db.finance("chat.clear");
  check("clearing the chat takes the proposals from it", await count(db, "assistant_actions"), 0);
}

// 5. BGN is fixed to the euro, whatever a rate feed says
{
  const db = await openTestDb();
  const rate = async () => Number((await db.one("SELECT per_eur FROM fx_rates WHERE currency = 'BGN'")).per_eur);
  await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { BGN: 1.9, EUR: 2, USD: 1.2 }, prices: [] })]);
  check("a feed doesn't change it", [await rate(), (await db.one("SELECT api.to_eur(12, 'USD')::float AS v")).v, (await db.one("SELECT api.to_eur(5, 'EUR')::float AS v")).v], [1.95583, 10, 5]);
  await db.one("UPDATE fx_rates SET per_eur = 1.9 WHERE currency = 'BGN' RETURNING per_eur"); // as 0.1.2 stored it
  await restart(db);
  check("one that 0.1.2 stored is put right at the next start", await rate(), 1.95583);
}

// 6. The app's own database role only works with data
{
  const db = await openTestDb();
  const denied = await db.pg.query("CREATE TABLE public.mine (id int)").then(() => "created", (e) => e.message);
  check("it can't create objects", denied, "permission denied for schema public");
}

finish("demo");
