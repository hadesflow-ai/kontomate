// Car and home reminders: the day of the month they keep, and which payment ticks which one.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

at("2026-12-20T12:00:00Z");
const db = await openTestDb();
await db.finance("categories.list");
const account = (await db.one(`WITH c AS (INSERT INTO connections (provider, external_id, name) VALUES ('import', 'Bank', 'Bank') RETURNING id)
  INSERT INTO accounts (connection_id, external_id, name, kind, currency) SELECT id, 'main', 'Bank', 'bank', 'EUR' FROM c RETURNING id::int`)).id;
const flat = async () => (await db.finance("properties.upsert", { name: "Flat", usage: "rented", is_default: true })).item.id;
const car = async () => (await db.finance("vehicles.upsert", { name: "Car" })).item.id;
const remindHome = async (property_id, p) => (await db.finance("properties.reminder_upsert", { property_id, kind: "rent", every_months: 1, ...p })).item;
const remindCar = async (vehicle_id, p) => (await db.finance("vehicles.reminder_upsert", { vehicle_id, kind: "other", ...p })).item;
const home = async (property_id) => (await db.finance("properties.overview", { property_id })).reminders;
const cars = async (vehicle_id) => Object.fromEntries((await db.finance("vehicles.overview", { vehicle_id })).reminders.map((r) => [r.title, [r.due_date, r.is_active, r.last_done]]));

// 1. The day of the month
{
  const id = await flat();
  let r = await remindHome(id, { due_date: "2026-01-31" });
  const dates = [];
  for (let i = 0; i < 5; i++) { r = (await db.finance("properties.reminder_done", { id: r.id })).item; dates.push(r.due_date); }
  check("the 31st stays the last day of each month", dates, ["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"]);
  r = await remindHome(id, { id: r.id, due_date: "2026-06-30", title: "Rent" });
  check("renaming it keeps the 31st", (await db.finance("properties.reminder_done", { id: r.id })).item.due_date, "2026-07-31");
  await remindHome(id, { id: r.id, due_date: "2026-08-30" });
  check("another date is a new day", (await db.finance("properties.reminder_done", { id: r.id })).item.due_date, "2026-09-30");
  check("and from there on", (await db.finance("properties.reminder_done", { id: r.id })).item.due_date, "2026-10-30");

  let y = await remindCar(await car(), { kind: "insurance", due_date: "2028-02-29", every_months: 12 });
  for (let i = 0; i < 4; i++) y = (await db.finance("vehicles.reminder_done", { id: y.id })).item;
  check("a yearly one of 29 February is back on it four years later", y.due_date, "2032-02-29");
}

// 2. Rent on the 5th, whatever is imported and in whatever order: the next one is due on 5 January
const months = ["2026-08-05", "2026-09-05", "2026-10-05", "2026-11-05", "2026-12-05"];
const twice = ["2026-10-25", "2026-11-05", "2026-11-25", "2026-12-05"];
for (const [label, due, days] of [["December", "2026-12-05", ["2026-12-05"]], ["November and December", "2026-12-05", ["2026-11-05", "2026-12-05"]],
  ["five months", "2026-12-05", months], ["four payments in two months", "2026-12-05", twice], ["five months for one that is behind", "2026-08-05", months]]) {
  for (const [order, list] of [["", days], [", newest first", [...days].reverse()]]) {
    for (const batch of [true, false]) {
      const id = await flat();
      await db.one("UPDATE properties SET is_default = (id = $1), is_active = (id = $1) RETURNING id", [id]);
      await remindHome(id, { due_date: due });
      const items = [];
      for (const d of list) {
        const t = await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description)
          VALUES ($1, 'x-' || gen_random_uuid(), $2, -650, 'EUR', 'RENT') RETURNING id::int`, [account, d]);
        items.push({ id: t.id, home: "rent" });
      }
      for (const part of batch ? [items] : items.map((i) => [i])) await db.one("SELECT api.link_property_costs($1::jsonb)", [JSON.stringify(part)]);
      check(`${label}${order}, ${batch ? "one file" : "one by one"}`, (await home(id)).map((r) => r.due_date), ["2027-01-05"]);
    }
  }
}

// 3. One payment, one reminder
{
  const id = await car();
  const cost = (p) => db.finance("vehicles.cost_upsert", { vehicle_id: id, kind: "other", spent_at: "2026-12-19", amount: 5, ...p });
  await remindCar(id, { title: "Parking permit", due_date: "2027-01-10", every_months: 12, amount: 60 });
  await remindCar(id, { title: "Leasing papers", due_date: "2027-01-20" });
  await cost({ note: "Air freshener" });
  check("a small thing under \"other\" ticks none of them", await cars(id), { "Parking permit": ["2027-01-10", true, null], "Leasing papers": ["2027-01-20", true, null] });
  await cost({ amount: 61.5, note: "City of Vienna" });
  check("the amount tells which one", await cars(id), { "Parking permit": ["2028-01-10", true, "2026-12-19"], "Leasing papers": ["2027-01-20", true, null] });
  await cost({ spent_at: "2026-12-20", note: "Fee for the leasing papers" });
  check("or its name; a one-off one is closed", (await cars(id))["Leasing papers"], ["2027-01-20", false, "2026-12-20"]);

  await remindCar(id, { kind: "insurance", title: "Third party", due_date: "2026-12-15", every_months: 12, amount: 96 });
  await remindCar(id, { kind: "insurance", title: "Assistance", due_date: "2026-12-30", every_months: 12, amount: 384 });
  await cost({ kind: "insurance", spent_at: "2026-12-16", amount: 384 });
  check("two of a kind: the one with that amount", [(await cars(id))["Third party"][0], (await cars(id)).Assistance[0]], ["2026-12-15", "2027-12-30"]);
  await cost({ kind: "insurance", spent_at: "2026-12-17", amount: 120 });
  check("no amount like it: the nearest date", (await cars(id))["Third party"][0], "2027-12-15");
}

finish("reminders");
