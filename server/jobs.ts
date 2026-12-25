/**
 * Background jobs, run inside the app.
 *
 * They run only while KontoMate (or its tray icon) is running. A job that was due while the computer was off runs
 * once at the next start: the last run of each job is kept in <dataDir>/../jobs.json.
 *
 *   prices   every 15 min   FX (Frankfurter), crypto and gold/silver (CoinGecko); no API key needed
 *   hourly   every hour     price and budget alerts, insights (api.job_alerts); with an AI key, uncategorised rows
 *   sync     every 6 hours  banks and platforms with the user's own keys (a bank allows about 4 unattended reads a day)
 *   daily    once a day     net-worth snapshot, subscriptions (api.job_net_worth_snapshot, job_detect_subscriptions)
 *   monthly  from the 1st   last month's report (by the user's AI; without a key, written from the month's figures)
 *   upkeep   once a day     the database's housekeeping (server/upkeep.ts), a minute after the start at the earliest
 */
import fs from "node:fs";
import path from "node:path";
import type { Ai } from "./ai/client";
import { categorizeNow } from "./ai/categorize";
import { writeMonthlyReport } from "./ai/report";
import type { Db } from "./db";
import { freeBytes } from "./files";
import { lastMonth, localDay, readZone } from "./time";
import { tidy } from "./upkeep";

type JobName = "prices" | "hourly" | "sync" | "daily" | "monthly" | "upkeep";
type State = Partial<Record<JobName, string>>; // ISO time of the last successful run, or "YYYY-MM" for monthly

export interface JobOptions {
  db: Db;
  stateFile: string;
  /** New notifications (to show as desktop notifications). */
  onNotify?: (items: { id: number; title: string; body: string; link: string | null }[]) => void;
  log?: (msg: string) => void;
  fetch?: typeof fetch;
  /** The user's AI (Settings → AI), or null: categorising and the AI report need it. */
  getAi?: () => Ai | null;
  /** Syncs the connected banks and platforms without the user present (server/connections/service.ts). */
  syncConnections?: () => Promise<unknown>;
}

const MIN = 60_000;
const EVERY = { prices: 15 * MIN, hourly: 60 * MIN, sync: 6 * 60 * MIN };

type Json = Record<string, unknown>;
interface CoinPrice { eur?: number; eur_24h_change?: number | null }

async function getJson<T extends Json>(f: typeof fetch, url: string): Promise<T> {
  const res = await f(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return (await res.json()) as T;
}

export function startJobs({ db, stateFile, onNotify, log = console.log, fetch: f = fetch, getAi = () => null, syncConnections }: JobOptions) {
  let state: State = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first start */ }
  const save = () => { try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); } catch (e) { log(`jobs: can't save state: ${e}`); } };
  const started = Date.now();
  let lastNotified = -1;
  let running = false;
  let stopped = false;

  const jobs: Record<JobName, () => Promise<void>> = {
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
    hourly: async () => {
      await db.one("SELECT api.job_alerts()");
      // Rows the Import page didn't categorise (no key then, or the app closed): a few batches an hour.
      const ai = getAi();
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
    sync: async () => {
      if (syncConnections) await syncConnections();
    },
    daily: async () => {
      await db.one("SELECT api.job_net_worth_snapshot()");
      await db.one("SELECT api.job_detect_subscriptions()");
    },
    monthly: async () => { await writeMonthlyReport(db, getAi(), lastMonth(), log); },
    upkeep: () => tidy(db, { stopped: () => stopped, compact: (freeBytes(path.dirname(stateFile)) ?? Infinity) > 200e6 }),
  };

  const due = (name: JobName, now: Date): boolean => {
    if (name === "monthly") return state.monthly !== lastMonth(now);
    if (name === "upkeep" && now.getTime() - started < MIN) return false;
    if (name === "daily" || name === "upkeep") return !state[name] || localDay(new Date(state[name]!)) !== localDay(now);
    return !state[name] || now.getTime() - Date.parse(state[name]!) >= EVERY[name] - 30_000;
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
    if (!slept && at - zoneRead < 60 * MIN) return;
    zoneRead = at;
    await readZone();
    await db.followZone();
  };

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await followZone();
      await notifyNew();
      const now = new Date();
      for (const name of Object.keys(jobs) as JobName[]) {
        if (stopped || !due(name, now)) continue;
        try {
          await jobs[name]();
          state[name] = name === "monthly" ? lastMonth(now) : now.toISOString();
          save();
        } catch (e) {
          log(`job ${name} failed: ${(e as Error).message}`);
        }
      }
      await notifyNew();
    } finally {
      running = false;
    }
  };

  const first = setTimeout(tick, 3_000); // let the window open first
  const timer = setInterval(tick, MIN);
  return {
    runNow: tick,
    stop: async () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
      while (running) await new Promise((r) => setTimeout(r, 50));
    },
  };
}
