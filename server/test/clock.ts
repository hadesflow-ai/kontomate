/**
 * For tests of the background jobs over days and months: Date.now is moved by the test, and the database's clock
 * follows it. No network: prices are scripted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SCHEMA } from "../app";
import { openDb, type Db } from "../db";
import { startJobs, type JobOptions } from "../jobs";

process.env.TZ = "Europe/Sofia";
const MIN = 60_000;
let t = 0;
Date.now = () => t;
export const at = (local: string) => { t = new Date(local).getTime(); };
export const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-jobs-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

at("2026-10-24T23:00:00");
export const db: Db = await openDb({ schema: SCHEMA, log: () => {} });
export const web = { online: true, prices: 0 };
const fetch = (async () => {
  web.prices += 1;
  if (!web.online) throw new TypeError("fetch failed");
  return new Response(JSON.stringify({ rates: { USD: 1.1 } }), { status: 200 });
}) as typeof globalThis.fetch;

let n = 0;
/** A fresh set of jobs; `did` counts the runs of each SQL job. */
export function jobsWith(more: Partial<JobOptions> = {}, stateFile = path.join(dir, `jobs-${n++}.json`)) {
  const did: Record<string, number> = {}, lines: string[] = [];
  const spy: Db = { ...db, one: (sql, params) => { const job = /api\.(job_\w+)/.exec(sql)?.[1]; if (job) did[job] = (did[job] ?? 0) + 1; return db.one(sql, params); }, asOwner: async (sql) => { const w = sql.split(" ")[0]; did[w] = (did[w] ?? 0) + 1; } };
  const jobs = startJobs({ db: spy, stateFile, log: (m) => { lines.push(m); }, fetch, ...more });
  const minutes = async (count: number, step = 1) => { for (let i = 0; i < count; i += step) { await jobs.runNow(); t += step * MIN; } };
  return { jobs, did, lines, stateFile, minutes, state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown> };
}
