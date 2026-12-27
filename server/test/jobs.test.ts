/**
 * The background jobs through midnight, the change of the clocks, a wrong clock, a day offline and a bank that never
 * answers. Run: npm run test:server
 */
import fs from "node:fs";
import type { SyncOutcome } from "../jobs";
import { at, db, jobsWith, web } from "./clock";
import { check, done } from "./harness";

// --- Days: the user's calendar, half past midnight and through the change of the clocks ---
at("2026-10-24T23:50:00");
let j = jobsWith();
await j.minutes(30); // until 00:20 local, still the day before in UTC
check("the daily job runs once a day, not every minute after midnight", j.did.job_net_worth_snapshot === 2, j.did);
await j.minutes(24 * 60 + 60, 15); // 25 October has 25 hours
check("…also on the day the clocks change", j.did.job_net_worth_snapshot === 3, [j.did, new Date(Date.now()).toString()]);
check("the housekeeping runs once a day too, not in the first minute", j.did.CHECKPOINT === 3, j.did);
await j.jobs.stop();
const again = jobsWith({}, j.stateFile);
await again.minutes(3);
check("a restart doesn't repeat what is done", !again.did.job_net_worth_snapshot && !again.did.job_alerts, again.did);
await again.jobs.stop();

// --- A clock that was wrong once ---
fs.writeFileSync(j.stateFile, JSON.stringify({ prices: "2031-01-01T00:00:00Z", hourly: "2031-01-01T00:00:00Z", daily: "2031-01-01T00:00:00Z", sync: "2031-01-01T00:00:00Z" }));
let synced = 0;
j = jobsWith({ syncConnections: async () => { synced += 1; return { results: [] }; } }, j.stateFile);
await j.minutes(1);
check("times in the future don't stop the jobs", j.did.job_net_worth_snapshot === 1 && j.did.job_alerts === 1 && synced === 1, [j.did, synced]);
await j.jobs.stop();

// --- Offline ---
web.online = false;
web.prices = 0;
const asked: (string | undefined)[] = [];
let answer: (only?: string) => SyncOutcome["results"] = () => [{ provider: "binance", ok: false, error: "service_unreachable:Binance" }, { provider: "enable_banking", ok: false, error: "fetch failed" }];
j = jobsWith({ syncConnections: async (only) => { asked.push(only); return { results: answer(only)?.filter((r) => !only || r.provider === only) }; } });
await j.minutes(120);
check("offline, prices are asked for a few times an hour, not every minute", web.prices <= 24, web.prices);
check("a sync that fails is tried again after five minutes, then less often", asked.length >= 6 && asked.length <= 10 && asked[0] === undefined, asked);
web.online = true;
answer = () => [{ provider: "binance", ok: true }, { provider: "enable_banking", ok: true }];
asked.length = 0;
await j.minutes(20);
check("online again, it happens at once: only what failed, and only once", asked.join() === "binance,enable_banking", asked);
asked.length = 0;
await j.minutes(5 * 60, 5);
check("…and the next one is the regular one", asked.length === 1 && asked[0] === undefined, asked);
answer = () => [{ provider: "binance", ok: false, error: "binance_http_500" }, { provider: "enable_banking", ok: false, error: "eb_bank_rate_limited" },
  { provider: "enable_banking", ok: false, error: "sync_incomplete:Two" }, { provider: "kraken", ok: true }];
await j.minutes(6 * 60, 5);
asked.length = 0;
await j.minutes(4 * 60, 5);
check("a bank that answered with an error isn't asked again before the next sync, a platform is", asked.length > 0 && asked.every((a) => a === "binance"), asked);
await j.jobs.stop();

// --- A job that hangs, and one that fails ---
let started = 0;
j = jobsWith({ patienceMs: 30, syncConnections: () => { started += 1; return new Promise(() => {}); }, onNotify: () => { throw new Error("no notifications here"); } });
await db.pg.query("INSERT INTO notifications (kind, title, body, dedupe_key) VALUES ('system', 'a', 'b', 'x1')").catch(() => {});
await j.minutes(20);
check("a hanging sync doesn't hold up the other jobs, and isn't started twice", started === 1 && j.did.job_net_worth_snapshot === 1 && j.did.job_alerts === 1 && j.did.VACUUM > 0, [started, j.did]);
const t0 = performance.now();
await j.jobs.stop();
check("…nor the app from closing", performance.now() - t0 < 4_000, performance.now() - t0);

await db.close();
done();
