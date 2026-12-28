/**
 * "Today" is the user's day: in the database, in every time zone, also when the computer moves to another one while
 * the app runs. Run: npm run test:server
 */
import { openDb } from "../db";
import { lastMonth, localDay, readZone } from "../time";
import { check, done } from "./harness";

const home = Intl.DateTimeFormat().resolvedOptions().timeZone;
const db = await openDb({ schema: ["CREATE TABLE users (id serial PRIMARY KEY, username text, password_hash text, role text, name text, salt text); CREATE ROLE kontomate_app;"] });
const inDb = () => db.one<{ zone: string; day: string; hour: string; minutes: number }>(
  "SELECT current_setting('TimeZone') AS zone, current_date::text AS day, to_char(now(), 'HH24') AS hour, extract(timezone FROM now())::int / 60 AS minutes");
const here = () => ({ day: localDay(), hour: String(new Date().getHours()).padStart(2, "0"), minutes: -new Date().getTimezoneOffset() });
const agree = (a: Awaited<ReturnType<typeof inDb>>, b = here()) => a?.day === b.day && a.hour === b.hour && a.minutes === b.minutes;

check("the database counts in the computer's time zone from the start", agree(await inDb()), [await inDb(), here()]);

// At any moment, one of the first two has another date than UTC.
const seen: unknown[] = [];
const days = new Set<string>();
for (const zone of ["Pacific/Kiritimati", "Pacific/Niue", "Europe/Sofia", "America/New_York", "Asia/Kolkata", "America/St_Johns", "Asia/Kathmandu", "UTC"]) {
  process.env.TZ = zone;
  await db.followZone();
  const got = await inDb();
  days.add(got!.day);
  if (!agree(got)) seen.push([zone, got, here()]);
}
check("…and follows it to any other, half hours included", seen.length === 0 && days.size > 1, [seen, [...days]]);
for (const zone of ["America/Coyhaique", "America/Asuncion"]) {
  process.env.TZ = zone; // newer than Postgres' list, or with newer rules than it has
  await db.followZone();
  const got = await inDb();
  check(`${zone}: the same day and hour as the computer`, agree(got), [got, here()]);
}

// The computer moves while the app runs: this process still has the old zone in mind.
process.env.TZ = home === "Asia/Tokyo" ? "UTC" : "Asia/Tokyo";
if (process.platform === "win32") delete process.env.TZ; // Windows: stays, as after a start in Tokyo
await readZone();
await db.followZone();
check("a change of the computer's zone is found", Intl.DateTimeFormat().resolvedOptions().timeZone === home && agree(await inDb()) && process.env.TZ === undefined, [Intl.DateTimeFormat().resolvedOptions().timeZone, await inDb()]);
const row = await db.one<{ t: Date; j: string }>("SELECT now() AS t, to_json(now()) AS j");
check("moments stay the same moments", Math.abs(row!.t.getTime() - Date.now()) < 5_000 && Math.abs(Date.parse(row!.j) - Date.now()) < 5_000, row);

process.env.TZ = "Europe/Sofia";
const night = new Date("2026-03-31T21:30:00Z"); // 00:30 on 1 April in Sofia
check("months and days are the user's, half past midnight too", localDay(night) === "2026-04-01" && lastMonth(night) === "2026-03", [localDay(night), lastMonth(night)]);
await db.close();
done();
