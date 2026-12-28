/**
 * Background jobs, run inside the app.
 *
 * They run only while KontoMate (or its tray icon) is running. A job that was due while the computer was off runs
 * once at the next start: the last run of each job is kept in <dataDir>/../jobs.json.
 *
 *   prices   every 15 min   FX (Frankfurter), crypto and gold/silver (CoinGecko); no API key needed
 *   sync     every 6 hours  banks and platforms with the user's own keys (a bank allows about 4 unattended reads a day)
 *   hourly   every hour     price and budget alerts, insights (api.job_alerts); with an AI key, uncategorised rows
 *   daily    once a day     net-worth snapshot, subscriptions (api.job_net_worth_snapshot, job_detect_subscriptions)
 *   monthly  once a month   last month's report (by the user's AI; without a key, written from the month's figures), as
 *                           soon as the month's data is there: see reportDue
 *   upkeep   once a day     the database's housekeeping (server/upkeep.ts), a minute after the start at the earliest
 *
 * Days and months are the user's (server/time.ts). A job that fails is tried again soon, then less and less often. One
 * that takes long goes on by itself while the others get their turn.
 */
import path from "node:path";
import type { Ai } from "./ai/client";
import { categorizeNow } from "./ai/categorize";
import { writeMonthlyReport } from "./ai/report";
import type { Db } from "./db";
import { freeBytes, readJson, writeFileSafe } from "./files";
import { lastMonth, localDay, readZone } from "./time";
import { tidy } from "./upkeep";

type JobName = "prices" | "sync" | "hourly" | "daily" | "monthly" | "upkeep";
/** A failed run: how many in a row, when the last one was, and for the sync which providers it was about. */
interface Failed { n: number; at: string; only?: string[] }
interface State extends Partial<Record<JobName, string>> { // ISO time of the last run (monthly: "YYYY-MM", kept for 0.1)
  /** The month whose report has been written, "YYYY-MM". */
  report?: string;
  failed?: Partial<Record<JobName, Failed>>;
}
export interface SyncOutcome { results?: { provider: string; ok: boolean; error?: string }[] }

export interface JobOptions {
  db: Db;
  stateFile: string;
  /** New notifications (to show as desktop notifications). */
  onNotify?: (items: { id: number; title: string; body: string; link: string | null }[]) => void;
  log?: (msg: string) => void;
  fetch?: typeof fetch;
  /** The user's AI (Settings → AI), or null: categorising and the AI report need it. */
  getAi?: () => Ai | null | Promise<Ai | null>;
  /** Syncs the connected banks and platforms without the user present, all or one (server/connections/service.ts). */
  syncConnections?: (only?: string) => Promise<SyncOutcome>;
  /** How long the next job waits for a slow one. */
  patienceMs?: number;
}

const MIN = 60_000, HOUR = 60 * MIN;
const EVERY = { prices: 15 * MIN, sync: 6 * HOUR, hourly: HOUR };
/** Minutes until a failed job is tried again: after the first failure, the second… */
const AGAIN: Record<JobName, number[]> = {
  prices: [2, 5, 15], sync: [5, 15, 30, 60, 120, 240], hourly: [5, 15, 60], daily: [5, 15, 60],
  monthly: [5, 15, 30, 60, 120], upkeep: [60, 240],
};
/** After this a job that is still going counts as failed. */
const GIVE_UP_MS = 30 * MIN;

/** Whether `ms` have passed since then. A time in the future is a clock that was wrong: that counts as passed. */
const passed = (at: string | undefined, ms: number, now: Date) => {
  const ago = now.getTime() - Date.parse(at ?? "");
  return !(ago >= -MIN && ago < ms);
};
/**
 * What is worth asking again before the next sync in six hours. A bank counts the reads without its customer, so it
 * is asked again only when it wasn't reached at all.
 */
const askAgain = (r: { provider: string; ok: boolean; error?: string }) =>
  !r.ok && (r.provider !== "enable_banking" || /unreachable|timeout|fetch failed|network/i.test(r.error ?? ""));

type Json = Record<string, unknown>;
interface CoinPrice { eur?: number; eur_24h_change?: number | null }

async function getJson<T extends Json>(f: typeof fetch, url: string): Promise<T> {
  const res = await f(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return (await res.json()) as T;
}

export function startJobs({ db, stateFile, onNotify, log = console.log, fetch: f = fetch, getAi = () => null, syncConnections, patienceMs = 2 * MIN }: JobOptions) {
  const state: State = readJson<State>(stateFile) ?? {};
  const save = () => { try { writeFileSafe(stateFile, JSON.stringify(state, null, 2)); } catch (e) { log(`jobs: can't save state: ${e}`); } };
  const started = new Date(Date.now()).toISOString();
  let lastNotified = -1;
  let ticking = false;
  let stopped = false, over = false;
  const running = new Map<JobName, Promise<void>>();

  const jobs: Record<JobName, (now: Date) => Promise<void>> = {
    prices: async () => {
      const t = ((await db.one<{ t: Record<string, string[]> }>("SELECT api.job_price_targets() AS t"))?.t) ?? {};
      const ids = [...new Set([...(t.coingecko ?? []), "pax-gold", "kinesis-silver"])];
      const [fx, cg] = await Promise.all([
        getJson<{ rates?: Record<string, number> }>(f, "https://api.frankfurter.dev/v1/latest?base=EUR").catch((e) => { log(`prices: FX: ${e.message}`); return {} as { rates?: Record<string, number> }; }),
        getJson<Record<string, CoinPrice>>(f, `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=eur&include_24hr_change=true`)
          .catch((e) => { log(`prices: crypto: ${e.message}`); return {} as Record<string, CoinPrice>; }),
      ]);
      const prices: unknown[] = [];
      for (const id of t.coingecko ?? []) {
        const p = cg[id];
        if (p && Number(p.eur) > 0) prices.push({ source: "coingecko", price_symbol: id, price: Number(p.eur), currency: "EUR", change_24h_pct: p.eur_24h_change ?? null });
      }
      // Gold and silver: coins backed 1:1 by one troy ounce (PAX Gold, Kinesis Silver); stored per gram in EUR.
      for (const [symbol, id] of [["XAU", "pax-gold"], ["XAG", "kinesis-silver"]]) {
        const p = cg[id];
        if (p && Number(p.eur) > 0) prices.push({ source: "metals", price_symbol: symbol, price: Number(p.eur), currency: "EUR", change_24h_pct: p.eur_24h_change ?? null });
      }
      if (!fx.rates && !prices.length) throw new Error("no prices (offline?)");
      await db.one("SELECT api.job_store_prices($1::jsonb)", [JSON.stringify({ fx: fx.rates ?? {}, prices })]);
    },
    sync: async (now) => {
      if (!syncConnections) return;
      const before = state.failed?.sync;
      const all = !before?.only || passed(state.sync, EVERY.sync, now);
      const results = [];
      for (const only of all ? [undefined] : before!.only!) results.push(...((await syncConnections(only)).results ?? []));
      if (all) state.sync = now.toISOString();
      const again = [...new Set(results.filter(askAgain).map((r) => r.provider))];
      if (again.length) failedNow("sync", now, `${again.join(", ")} not read`, again);
      else if (state.failed) delete state.failed.sync;
    },
    hourly: async () => {
      await db.one("SELECT api.job_alerts()");
      // Rows the Import page didn't categorise (no key then, or the app closed): a few batches an hour.
      const ai = await getAi();
      if (!ai) return;
      for (let i = 0; i < 5; i++) {
        try {
          await db.internal("usage.take", { kind: "categorize" });
          const r = await categorizeNow(db, ai);
          if (!r.remaining || !r.updated) break;
        } catch (e) {
          log(`hourly: categorise: ${(e as Error).message}`);
          break;
        }
      }
    },
    daily: async () => {
      await db.one("SELECT api.job_net_worth_snapshot()");
      await db.one("SELECT api.job_detect_subscriptions()");
    },
    monthly: async (now) => {
      const period = lastMonth(now);
      if (!(await reportDue(period, now))) return;
      // The AI may only be out of reach for now; after some tries the figures have to do.
      const patient = (state.failed?.monthly?.n ?? 0) < AGAIN.monthly.length;
      if (await writeMonthlyReport(db, await getAi(), period, log, patient) === "written") { state.report = period; log(`monthly report for ${period} written`); }
    },
    upkeep: () => tidy(db, { stopped: () => stopped, compact: (freeBytes(path.dirname(stateFile)) ?? Infinity) > 200e6 }),
  };

  /**
   * The report is written once, with the whole month in it: until the 8th it waits for accounts whose statement is
   * missing (they had one the month before) and for a sync that failed, and always for an hour after an import, since
   * the next file is often on its way.
   */
  const reportDue = async (period: string, now: Date): Promise<boolean> => {
    const r = await db.one<{ written: boolean; importing: boolean; missing: boolean }>(`SELECT
      EXISTS (SELECT 1 FROM monthly_reports WHERE period = $1) AS written,
      EXISTS (SELECT 1 FROM imported_files WHERE imported_at > now() - interval '1 hour') AS importing,
      EXISTS (SELECT 1 FROM api.coverage_months(3) m JOIN api.coverage_months(3) b USING (account_id)
        WHERE m.period = ($1 || '-01')::date AND NOT m.covered
          AND b.period = m.period - interval '1 month' AND b.covered) AS missing`, [period]);
    if (r?.written) state.report = period;
    const early = now.getDate() < 8;
    return !r?.written && !r?.importing && !(early && (r?.missing || !!state.failed?.sync));
  };
  /** When the month's data was looked at last; not kept, so a start looks at once. */
  let lookedForReport: string | undefined;

  const due = (name: JobName, now: Date): boolean => {
    const failed = state.failed?.[name];
    if (name === "sync" && failed?.only && passed(state.sync, EVERY.sync, now)) return true;
    if (failed) return passed(failed.at, AGAIN[name][Math.min(failed.n, AGAIN[name].length) - 1] * MIN, now);
    switch (name) {
      case "monthly": return state.report !== lastMonth(now) && passed(lookedForReport, HOUR, now);
      case "upkeep": if (!passed(started, MIN, now)) return false; // falls through: once a day
      case "daily": return !state[name] || localDay(new Date(state[name]!)) !== localDay(now);
      default: return passed(state[name], EVERY[name] - MIN / 2, now);
    }
  };

  const failedNow = (name: JobName, now: Date, why: string, only?: string[]) => {
    const n = (state.failed?.[name]?.n ?? 0) + 1;
    state.failed = { ...state.failed, [name]: { n, at: now.toISOString(), only } };
    log(`job ${name} failed (${n}): ${why}`);
  };

  /** Runs a job; the next one waits for it, but not for ever. */
  const run = async (name: JobName, now: Date): Promise<void> => {
    let giveUp: ReturnType<typeof setTimeout> | undefined, enough: ReturnType<typeof setTimeout> | undefined;
    const job = Promise.race([
      jobs[name](now),
      new Promise<never>((_ok, no) => { giveUp = setTimeout(() => no(new Error("no end in sight")), GIVE_UP_MS); }),
    ]).then(() => {
      if (name === "sync") return; // keeps its own account
      if (name === "monthly") { lookedForReport = now.toISOString(); if (state.report) state.monthly = state.report; } else state[name] = now.toISOString();
      if (state.failed?.[name]) {
        delete state.failed[name];
        // Prices are there again, so the internet is: whatever else failed needn't wait any longer.
        if (name === "prices") for (const other of Object.values(state.failed)) other.at = new Date(0).toISOString();
      }
    }, (e) => failedNow(name, now, (e as Error).message, state.failed?.[name]?.only)).finally(() => {
      clearTimeout(giveUp);
      clearTimeout(enough);
      running.delete(name);
      if (!over) save();
    });
    running.set(name, job);
    await Promise.race([job, new Promise((ok) => { enough = setTimeout(ok, patienceMs); })]);
  };

  const notifyNew = async () => {
    if (!onNotify) return;
    const rows = await db.all<{ id: number; title: string; body: string; link: string | null }>(
      "SELECT id::int, title, body, link FROM notifications WHERE read_at IS NULL AND id > $1 ORDER BY id LIMIT 5",
      [lastNotified < 0 ? 2 ** 31 - 1 : lastNotified],
    );
    if (lastNotified < 0) {
      // First pass: remember where we are; only notifications that arrive from now on pop up.
      lastNotified = Number((await db.one<{ m: number }>("SELECT coalesce(max(id), 0)::int AS m FROM notifications"))?.m ?? 0);
      return;
    }
    if (rows.length) { lastNotified = rows[rows.length - 1].id; onNotify(rows); }
  };

  let ticked = Date.now(), zoneRead = ticked;
  /** After a sleep (a laptop travels closed) and once an hour, the computer may be in another time zone. */
  const followZone = async () => {
    const at = Date.now(), slept = at - ticked > 3 * MIN;
    ticked = at;
    if (!slept && at - zoneRead < HOUR) return;
    zoneRead = at;
    await readZone();
    await db.followZone();
  };
  /** Notifications and the time zone are no reason to skip the jobs. */
  const quietly = async (what: string, step: () => Promise<void>) => { try { await step(); } catch (e) { log(`${what}: ${(e as Error).message}`); } };

  const tick = async () => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      await quietly("time zone", followZone);
      await quietly("notifications", notifyNew);
      for (const name of Object.keys(jobs) as JobName[]) {
        const now = new Date(Date.now()); // tests set Date.now, which the database's clock follows too
        if (!stopped && !running.has(name) && due(name, now)) await run(name, now);
      }
      await quietly("notifications", notifyNew);
    } finally {
      ticking = false;
    }
  };

  const first = setTimeout(tick, 3_000); // let the window open first
  const timer = setInterval(tick, MIN);
  return {
    runNow: tick,
    /** Waits a moment for a job at work; one that hangs doesn't keep the app from closing. */
    stop: async () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
      await Promise.race([Promise.allSettled(running.values()), new Promise((r) => setTimeout(r, 3_000).unref())]);
      over = true;
    },
  };
}
