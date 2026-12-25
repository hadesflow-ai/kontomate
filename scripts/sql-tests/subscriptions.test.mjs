// Subscriptions and bills: what counts as one, when one has ended, and when a payment is really missing.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

const names = { groceries: "Храна и супермаркет", food: "Ресторанти и кафе", transport: "Транспорт и гориво", rent: "Жилище и наем",
  bills: "Сметки и комунални", phone: "Телефон и интернет", subs: "Абонаменти", shopping: "Пазаруване", travel: "Пътувания", fun: "Развлечения" };
// The same day of n months, the last one in the month of `last`.
const monthly = (last, n) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(+last.slice(0, 4), +last.slice(5, 7) - n + i, +last.slice(8))).toISOString().slice(0, 10));

/** A database with one imported bank account per name, and pay(account, dates, amount, who, category). */
async function open(day, ...accounts) {
  at(`${day}T12:00:00Z`);
  const db = await openTestDb();
  await db.finance("settings.set", { key: "language", value: "en" });
  const cats = Object.fromEntries((await db.finance("categories.list")).items.map((c) => [c.name, c.id]));
  const ids = {};
  for (const name of accounts) {
    ids[name] = (await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', $1, $1) RETURNING id)
      INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', $1, 'bank', 'EUR' FROM c RETURNING id::int`, [name])).id;
  }
  const pay = async (account, dates, amount, who, category = null) => {
    for (const d of dates) {
      await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, counterparty, description, category_id)
        VALUES ($1, 'x-' || gen_random_uuid(), $2, $3, 'EUR', $4, 'CARD PAYMENT', $5) RETURNING id`, [ids[account], d, -amount, who, category && cats[names[category]]]);
    }
  };
  const list = () => db.finance("subscriptions.list");
  const brief = async () => Object.fromEntries((await list()).items.map((s) => [s.display_name, `${s.kind} ${s.status} ${s.state ?? "-"}`]));
  const billNotes = async () => (await db.one("SELECT api.job_alerts() AS r")).r.filter((n) => n.kind === "bill").map((n) => n.title);
  return { ...db, ids, cats, pay, list, brief, billNotes, detect: () => db.one("SELECT api.job_detect_subscriptions()") };
}

// 1. What is a subscription, what is a bill, and what is neither.
{
  const db = await open("2026-12-20", "Main");
  await db.pay("Main", monthly("2026-12-09", 7), 15, "Netflix", "subs");
  await db.pay("Main", monthly("2026-12-10", 5), 40, "City Gym", "fun");
  await db.pay("Main", monthly("2026-12-08", 4), 9, "Cloud Storage");
  await db.pay("Main", monthly("2026-12-01", 7), 650, "Landlord", "rent");
  await db.pay("Main", monthly("2026-12-12", 7), 60, "Power Co", "bills");
  await db.pay("Main", monthly("2026-12-05", 7), 25, "A1", "phone");
  await db.pay("Main", monthly("2026-12-03", 5), 30, "Bulstrad Insurance"); // no category: by its name
  await db.pay("Main", monthly("2026-12-04", 5), 35, "Uniqa Versicherung", "transport"); // car insurance is a bill
  for (const [who, cat] of [["Lidl", "groceries"], ["Bistro", "food"], ["Shell", "transport"], ["Zara", "shopping"], ["Hotel", "travel"]]) await db.pay("Main", monthly("2026-12-07", 6), 50, who, cat);
  await db.pay("Main", ["2026-10-20", "2026-10-22", "2026-12-18"], 5, "Kiosk"); // 2 and 57 days apart, 29.5 on average
  await db.detect();
  check("subscriptions and bills, no everyday shopping", await db.brief(), {
    Netflix: "subscription active upcoming", "City Gym": "subscription active upcoming", "Cloud Storage": "subscription active upcoming",
    Landlord: "bill active upcoming", "Power Co": "bill active upcoming", A1: "bill active upcoming",
    "Bulstrad Insurance": "bill active upcoming", "Uniqa Versicherung": "bill active upcoming" });
  const l = await db.list();
  check("two totals a month, and both together", [l.monthly_eur, l.bills_monthly_eur, l.monthly_total_eur], [64, 800, 864]);
  check("the account that pays", l.items.find((s) => s.display_name === "Netflix").account_name, "Main");

  // The owner files the shop under groceries: it is no longer a subscription, without waiting for tomorrow's job.
  await db.pay("Main", monthly("2026-12-06", 4), 12, "Corner Shop");
  check("new payments show at once", (await db.brief())["Corner Shop"], "subscription active upcoming");
  await db.one("UPDATE transactions SET category_id = $1 WHERE counterparty = 'Corner Shop' RETURNING id", [db.cats[names.groceries]]);
  await db.detect();
  check("filed under groceries, it is none", "Corner Shop" in (await db.brief()), false);
  await db.one("DELETE FROM transactions WHERE counterparty = 'City Gym' RETURNING id");
  await db.detect();
  check("its payments deleted: gone too", "City Gym" in (await db.brief()), false);
}

// 2. A cancelled one ends, once its account has data more than 35 days past the date it was expected.
{
  const db = await open("2026-07-01", "Main");
  await db.pay("Main", monthly("2026-06-05", 6), 50, "Gym Fitness", "fun");
  await db.pay("Main", monthly("2026-06-09", 6), 15, "Netflix", "subs");
  await db.detect();
  check("July: both run", (await db.list()).monthly_eur, 65);
  at("2026-12-20T12:00:00Z");
  check("no newer data: nothing is known, both still count", (await db.list()).monthly_eur, 65);
  await db.pay("Main", monthly("2026-12-09", 6), 15, "Netflix", "subs");
  const l = await db.list();
  check("the gym has ended, Netflix runs", await db.brief(), { "Gym Fitness": "subscription ended -", Netflix: "subscription active upcoming" });
  check("only what still runs is in the total", [l.monthly_eur, l.missed_count], [15, 0]);
  check("an ended one is no missed payment", await db.billNotes(), []);
  await db.pay("Main", ["2026-12-15"], 50, "Gym Fitness", "fun");
  check("a new charge starts it again", (await db.brief())["Gym Fitness"], "subscription active upcoming");
}

// 3. A payment is missing only when its own account has newer data.
{
  const db = await open("2026-12-20", "Bank A", "Bank B");
  await db.pay("Bank A", monthly("2026-11-05", 6), 45, "A1 Mobile", "phone"); // Bank A is imported up to November
  await db.detect();
  await db.pay("Bank B", ["2026-12-19"], 3, "Coffee");
  await db.finance("transactions.add", { booked_at: "2026-12-20", amount: -4, description: "Ice cream" }); // cash
  check("another bank or cash is newer: just expected", await db.brief(), { "A1 Mobile": "bill active upcoming" });
  check("no alert", await db.billNotes(), []);
  await db.pay("Bank A", ["2026-12-15"], 20, "Bakery");
  check("Bank A's December is in, without the charge: missed", [await db.brief(), (await db.list()).missed_count], [{ "A1 Mobile": "bill active missed" }, 1]);
  check("the alert, once", [await db.billNotes(), await db.billNotes()], [["No charge from A1 Mobile this time"], []]);
}

// 4. A connected bank that was read is up to date, also without newer payments in the account.
{
  const db = await open("2026-12-20", "Main");
  await db.one("UPDATE connections SET provider = 'enable_banking' WHERE external_id = 'Main' RETURNING id");
  await db.pay("Main", monthly("2026-11-05", 6), 45, "A1 Mobile", "phone");
  await db.detect();
  check("not read since: just expected", await db.brief(), { "A1 Mobile": "bill active upcoming" });
  await db.one("INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES ($1, '2026-12-20', 100, 'EUR') RETURNING amount", [db.ids.Main]);
  check("read today without the charge: missed", await db.brief(), { "A1 Mobile": "bill active missed" });
}

// 5. A known one survives a month that was never imported; a new one needs every payment 20 to 40 days apart.
{
  const db = await open("2026-10-01", "Main");
  await db.pay("Main", monthly("2026-09-09", 4), 15, "Netflix", "subs");
  await db.detect();
  at("2026-12-20T12:00:00Z");
  await db.pay("Main", monthly("2026-12-09", 2), 15, "Netflix", "subs"); // October's statement is missing
  await db.pay("Main", ["2026-08-11", "2026-09-10", "2026-11-11", "2026-12-10"], 8, "Magazine");
  check("the known one stays and is expected next in January", [await db.brief(), (await db.list()).items[0].next_expected], [{ Netflix: "subscription active upcoming" }, "2027-01-09"]);
}

// 6. What 0.1.2 stored: groceries and ended ones as active, without a kind or an account.
{
  const db = await open("2026-12-20", "Main");
  await db.pay("Main", monthly("2026-12-07", 6), 50, "Lidl", "groceries");
  await db.pay("Main", monthly("2026-12-09", 6), 15, "Netflix", "subs");
  await db.pay("Main", monthly("2026-05-05", 5), 50, "Gym Fitness", "fun");
  await db.pay("Main", monthly("2026-12-10", 6), 10, "Spotify", "subs");
  await db.pay("Main", ["2026-02-02", "2026-02-04", "2026-04-02"], 60, "Fuel Stop"); // uncategorised, 2 and 57 days apart
  const old = (who, status, last, next) => db.one(`INSERT INTO detected_subscriptions (merchant_key, display_name, avg_amount, currency, charges, first_seen, last_seen, next_expected, last_amount, status)
    SELECT api.merchant_key(counterparty, description), counterparty, 10, 'EUR', count(*), min(booked_at), $3::date, $4::date, 10, $2 FROM transactions WHERE counterparty = $1 GROUP BY 1, 2 RETURNING id`, [who, status, last, next]);
  await old("Lidl", "active", "2026-12-07", "2027-01-06");
  await old("Netflix", "active", "2026-12-09", "2027-01-08");
  await old("Gym Fitness", "active", "2026-05-05", "2026-06-04");
  await old("Fuel Stop", "active", "2026-04-02", "2026-05-02");
  await old("Spotify", "ignored", "2026-12-10", "2027-01-09");
  check("after the update the list is right at once", await db.brief(), { Netflix: "subscription active upcoming", "Gym Fitness": "subscription ended -", Spotify: "subscription ignored -" });
}

// 7. The demo, on any day of a month: its subscriptions and bills, and none of its shops.
for (const day of ["2026-12-01", "2026-12-03", "2026-12-14", "2026-12-31", "2026-03-01"]) {
  at(`${day}T12:00:00Z`);
  const db = await openTestDb();
  await db.finance("settings.set", { key: "language", value: "en" });
  await db.finance("demo.load");
  await db.one("SELECT api.job_detect_subscriptions()");
  const { items } = await db.finance("subscriptions.list");
  check(`demo on ${day}`, items.map((s) => `${s.display_name} ${s.kind} ${s.status} ${s.state}`).sort(), ["A1 bill active upcoming", "Energo-Pro bill active upcoming",
    "Landlord bill active upcoming", "Netflix subscription active upcoming", "Spotify subscription active upcoming"]);
}

finish("subscriptions");
