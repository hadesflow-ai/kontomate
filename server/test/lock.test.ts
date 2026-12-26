/**
 * The app lock: how the password is kept, how often it can be tried, and what keeps the app open. The clock is a
 * variable. Run: npm run test:server
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db";
import { createLock } from "../lock";
import { createRoutes } from "../routes";
import { check, done } from "./harness";
import { root } from "./folders";

let time = Date.parse("2026-12-26T10:00:00Z");
const now = () => time;
const MIN = 60_000;
const file = (name: string) => path.join(root, name);
const saved = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown> & { hash: string; salt: string };
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);

// --- A lock set by 0.1.2: four characters, lighter settings, and the file doesn't say which ---
const old = file("old.json");
const salt = crypto.randomBytes(16);
fs.writeFileSync(old, JSON.stringify({ salt: salt.toString("base64"), idle_minutes: 15,
  hash: crypto.scryptSync("1234", salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 1 << 27 }).toString("base64") }));
const before = saved(old).hash;
let lock = createLock(old, now);
check("a wrong password doesn't open an old lock, and changes nothing about it", await outcome(lock.unlock("12345")) === "wrong_password" && lock.isLocked() && saved(old).hash === before, saved(old));
check("the right one does, however short", await outcome(lock.unlock("1234")) === "ok" && !lock.isLocked(), lock.status());
const now2 = saved(old);
check("…and is then kept with the stronger settings, which the file names", now2.hash !== before && JSON.stringify(now2.scrypt) === JSON.stringify({ N: 1 << 15, r: 8, p: 3 }) && now2.idle_minutes === 15, now2);
check("…as it says", now2.hash === crypto.scryptSync("1234", Buffer.from(now2.salt, "base64"), 32, { N: 1 << 15, r: 8, p: 3, maxmem: 1 << 27 }).toString("base64"), null);
lock = createLock(old, now);
check("…and opens after a restart", lock.isLocked() && await outcome(lock.unlock("1234")) === "ok" && saved(old).hash === now2.hash, saved(old));

// --- New passwords ---
const f = file("lock.json");
lock = createLock(f, now);
check("a new password needs eight characters", await outcome(lock.set("1234567", undefined, 15)) === "password_min_length:8" && !fs.existsSync(f), lock.status());
await lock.set("correct horse", undefined, 15);
check("…also when the old one had fewer", await outcome(createLock(old, now).set("4321", "1234", 15)) === "password_min_length:8", null);

// --- Tries ---
const many = await Promise.all(Array.from({ length: 20 }, (_, i) => outcome(lock.unlock(`guess ${i}`))));
check("twenty tries at once: five are looked at", many.filter((m) => m === "wrong_password").length === 5 && many.filter((m) => m === "lock_wait").length === 15, many);
check("the right password waits too", await outcome(lock.unlock("correct horse")) === "lock_wait" && lock.status().wait_seconds === 30, lock.status());
lock = createLock(f, now);
check("closing the app doesn't end the wait", await outcome(lock.unlock("correct horse")) === "lock_wait" && lock.status().wait_seconds === 30, lock.status());
time += 31_000;
check("after it there is one more try, not five", await outcome(lock.unlock("wrong again")) === "wrong_password" && await outcome(lock.unlock("correct horse")) === "lock_wait", lock.status());
time += 31_000;
check("the right password ends the counting", await outcome(lock.unlock("correct horse")) === "ok" && saved(f).tries === 0 && lock.status().wait_seconds === 0, saved(f));

lock = createLock(f, now);
const checking = outcome(lock.unlock("a guess"));
check("a try is on the disk before the answer: ending the app in between doesn't take it back", saved(f).tries === 1, saved(f));
await checking;
for (let i = 0; i < 4; i++) await outcome(lock.unlock("a guess"));
time -= 24 * 60 * MIN; // the clock was wrong and is set back
lock = createLock(f, now);
check("a clock set back doesn't make the wait longer", lock.status().wait_seconds === 30, lock.status());
time += 31_000;

const write = fs.writeFileSync;
fs.writeFileSync = (() => { throw Object.assign(new Error("ENOSPC: simulated"), { code: "ENOSPC" }); }) as typeof fs.writeFileSync;
const full = [await outcome(lock.unlock("a guess")), lock.status().wait_seconds];
time += 31_000;
full.push(await outcome(lock.unlock("correct horse")));
fs.writeFileSync = write;
check("a full disk neither locks the user out nor stops the counting", full.join() === "wrong_password,30,ok", full);

// --- What counts as activity ---
const db = { finance: async () => ({ settings: {}, items: [] }) } as unknown as Db;
const routes = createRoutes({ db, lock, mcp: { command: "", args: [] } });
const call = async (route: string, body: Record<string, unknown>) => (await routes[`POST /api/${route}`](body))[0];
time += 10 * MIN;
const page = [await call("mcp", { action: "info" })];
time += 10 * MIN;
page.push(await call("finance", { method: "dashboard.summary" }));
time += 10 * MIN;
page.push(await call("finance", { method: "dashboard.summary" }));
check("the app stays open while its window is used, Settings included", page.join() === "200,200,200", page);
time += 10 * MIN;
const ai = [await call("mcp", { action: "call", name: "get_overview" }), await call("mcp", { action: "tools" })];
time += 6 * MIN;
ai.push(await call("mcp", { action: "call", name: "get_overview" }), await call("finance", { method: "dashboard.summary" }));
check("questions from an AI app don't keep it open", ai.join() === "200,200,423,423" && lock.isLocked(), ai);

done();
