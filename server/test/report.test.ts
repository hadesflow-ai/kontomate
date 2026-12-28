/**
 * When the monthly report is written: once, as soon as the month's statements are there. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import type { Ai } from "../ai/client";
import { at, db, dir, jobsWith } from "./clock";
import { check, done } from "./harness";

const reports = async () => (await db.all<{ period: string; content: string }>("SELECT period, content FROM monthly_reports ORDER BY period"));
const file = (() => { let i = 0; return () => String(i++).padStart(64, "a"); })();
const bank = (name: string, month: string) => db.finance("transactions.import", {
  new_account: { bank: name, name, currency: "EUR" }, files: [{ sha256: file(), name: `${name}-${month}.csv` }],
  rows: [{ date: `${month}-03`, amount: 2000, description: "Salary" }, { date: `${month}-14`, amount: -120.5, description: "Shop" }],
}) as Promise<{ account_id: number }>;
const more = (account_id: number, month: string) => db.finance("transactions.import", {
  account_id, files: [{ sha256: file(), name: `${month}.csv` }], rows: [{ date: `${month}-05`, amount: -75, description: "Shop" }],
});

at("2026-11-30T12:00:00");
const { account_id: a } = await bank("Bank A", "2026-10");
const { account_id: b } = await bank("Bank B", "2026-10");
at("2026-12-01T09:00:00");
fs.writeFileSync(path.join(dir, "old.json"), JSON.stringify({ monthly: "2026-11" })); // 0.1: "done" on the 1st, without data
let j = jobsWith({}, path.join(dir, "old.json"));
await j.minutes(120, 10);
check("no statement for November yet: no report", (await reports()).length === 0, await reports());
at("2026-12-03T10:00:00");
await more(a, "2026-11");
await j.minutes(180, 10);
check("one of two statements: it waits for the other", (await reports()).length === 0, await reports());
at("2026-12-04T10:00:00");
await more(b, "2026-11");
await j.minutes(50, 10);
check("both are there: not in the first hour, another file may follow", (await reports()).length === 0, await reports());
await j.minutes(120, 10);
let r = await reports();
check("…then the report is written, though 0.1 had marked the month as done", r.length === 1 && r[0].period === "2026-11", r);
await db.pg.query("DELETE FROM monthly_reports");
await j.minutes(180, 10);
check("…once: a deleted one doesn't come back", (await reports()).length === 0 && j.state().report === "2026-11", [await reports(), j.state()]);
await j.jobs.stop();

at("2027-01-02T09:00:00");
await more(a, "2026-12");
let fails = 0;
const ai = { model: "m", chat: async () => { fails += 1; throw new Error("ai_unreachable"); } } as unknown as Ai;
j = jobsWith({ getAi: () => ai });
at("2027-01-07T20:00:00");
await j.minutes(120, 10);
check("a statement that never comes: it waits until the 7th", (await reports()).length === 0 && fails === 0, [await reports(), fails]);
at("2027-01-08T08:00:00");
await j.minutes(60, 1);
check("on the 8th it is written with what is there; the AI out of reach is asked again first", (await reports()).length === 0 && fails >= 3 && fails <= 5, [await reports(), fails]);
await j.minutes(4 * 60, 5);
r = await reports();
check("…and in the end the figures have to do", r.length === 1 && r[0].period === "2026-12" && r[0].content.length > 50 && fails === 5, [r.length, fails]);
await j.jobs.stop();

await db.close();
done();
