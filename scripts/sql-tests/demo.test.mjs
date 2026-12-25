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

// 2. "Delete everything" while the demo is loaded
{
  at("2026-12-10T12:00:00Z");
  const db = await openTestDb();
  await db.finance("demo.load");
  await db.finance("portfolio.manual_upsert", { asset: { symbol: "HOUSEFUND", name: "My fund", asset_class: "fund" }, quantity: 1, price: 10, price_currency: "EUR" });
  await db.finance("assistant.propose", { method: "transactions.add", params: { booked_at: "2026-12-10", amount: -5, description: "Coffee with Ann" } });
  for (const a of (await db.finance("alerts.list")).items) await db.finance("alerts.delete", { id: a.id });
  check("without the word nothing is deleted", [await db.internal("data.delete_all").catch((e) => e.message), (await count(db, "transactions")) > 0], ["confirm_delete", true]);
  await db.internal("data.delete_all", { confirm: "ИЗТРИЙ" });
  check("it takes what the assistant proposed and the owner's own assets", [await count(db, "assistant_actions"), await count(db, "assets WHERE owner_user_id IS NOT NULL")], [0, 0]);
  check("the two alerts every account starts with are back", (await db.finance("alerts.list")).items.map((a) => [a.kind, Number(a.threshold)]).sort(), [["budget_exceeded", 100], ["large_expense", 300]]);
  check("the demo is forgotten and can be loaded again", await db.finance("demo.status"), { loaded: false, can_load: true });
  await limit(db, GROCERIES, 350);
  check("so removing it can't touch the new limits", [await db.failsWith("demo.clear"), await limits(db)], ["demo_not_loaded", { [GROCERIES]: 350 }]);
}

// 3. Clearing the chat, and the export
{
  const db = await openTestDb();
  await db.finance("assistant.propose", { method: "transactions.add", params: { booked_at: "2026-12-10", amount: -5, description: "Coffee with Ann" } });
  const data = await db.finance("data.export");
  const tables = (await db.one("SELECT api.user_tables() AS t")).t.map((t) => (t === "user_settings" ? "settings" : t));
  check("the export has every table with the owner's data", tables.filter((t) => !(t in data)), []);
  check("and what is in it", [data.assistant_actions.length, Array.isArray(data.cost_targets), data.categories.length > 10, "assets" in data], [1, true, true, true]);
  await db.finance("chat.clear");
  check("clearing the chat takes the proposals from it", await count(db, "assistant_actions"), 0);
}

// 4. BGN is fixed to the euro, whatever a rate feed says
{
  const db = await openTestDb();
  const rate = async () => Number((await db.one("SELECT per_eur FROM fx_rates WHERE currency = 'BGN'")).per_eur);
  await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: { BGN: 1.9, EUR: 2, USD: 1.2 }, prices: [] })]);
  check("a feed doesn't change it", [await rate(), (await db.one("SELECT api.to_eur(12, 'USD')::float AS v")).v, (await db.one("SELECT api.to_eur(5, 'EUR')::float AS v")).v], [1.95583, 10, 5]);
  await db.one("UPDATE fx_rates SET per_eur = 1.9 WHERE currency = 'BGN' RETURNING per_eur"); // as 0.1.2 stored it
  await restart(db);
  check("one that 0.1.2 stored is put right at the next start", await rate(), 1.95583);
}

// 5. The app's own database role only works with data
{
  const db = await openTestDb();
  const denied = await db.pg.query("CREATE TABLE public.mine (id int)").then(() => "created", (e) => e.message);
  check("it can't create objects", denied, "permission denied for schema public");
}

finish("demo");
