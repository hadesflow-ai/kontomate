/**
 * Sync the user's bank consents (Enable Banking) and platforms (their own read-only keys) into the database through
 * api.internal('sync.store'). Run by the Sync button (POST /api/connections) and by the scheduler (server/jobs.ts).
 * One failing bank or platform never stops the others: its connection is marked 'error' (or 'expired' for a dead
 * bank consent). Ported from the hosted app's functions/api/_sync.ts.
 */
import type { Db } from "../db";
import {
  BANK_RATE_LIMIT_HOURS, enableBankingConfigured, fetchBankAccount, isBankRateLimited, isDeadSession, isUnknownAccount, stopsBank,
  type PsuContext,
} from "./enablebanking";
import type { DirectionStats } from "./bank-payments";
import { ApiError, loggedError, shownError } from "./errors";
import { hideIbans, shortIban } from "./iban";
import { binanceConfigured, fetchBinance } from "./platforms/binance";
import { trading212Configured, fetchTrading212 } from "./platforms/trading212";
import { ibkrConfigured, fetchIbkr } from "./platforms/ibkr";
import { krakenConfigured, fetchKraken } from "./platforms/kraken";
import { coinbaseConfigured, fetchCoinbase } from "./platforms/coinbase";
import { bybitConfigured, fetchBybit } from "./platforms/bybit";
import { etoroConfigured, fetchEtoro } from "./platforms/etoro";
import type { Env, SyncAccount, SyncBatch } from "./types";

export type PlatformProvider = "binance" | "trading212" | "ibkr" | "kraken" | "coinbase" | "bybit" | "etoro";
export const PLATFORM_PROVIDERS: PlatformProvider[] = ["binance", "trading212", "ibkr", "kraken", "coinbase", "bybit", "etoro"];
export type Provider = "enable_banking" | "binance" | "trading212" | "ibkr" | "kraken" | "coinbase" | "bybit" | "etoro";
export const PROVIDERS: Provider[] = ["enable_banking", "binance", "trading212", "ibkr", "kraken", "coinbase", "bybit", "etoro"];

/** Which providers have the user's keys (Env from keys.ts). */
export function configuredProviders(env: Env): Record<Provider, boolean> {
  return {
    enable_banking: enableBankingConfigured(env),
    binance: binanceConfigured(env),
    trading212: trading212Configured(env),
    ibkr: ibkrConfigured(env),
    kraken: krakenConfigured(env),
    coinbase: coinbaseConfigured(env),
    bybit: bybitConfigured(env),
    etoro: etoroConfigured(env),
  };
}

/** Each platform's display name and reader; saving a key runs the same reader to check it. */
export const PLATFORM_READERS: Record<PlatformProvider, { name: string; fetch: (env: Env) => Promise<SyncBatch> }> = {
  binance: { name: "Binance", fetch: fetchBinance },
  trading212: { name: "Trading 212", fetch: fetchTrading212 },
  ibkr: { name: "Interactive Brokers", fetch: fetchIbkr },
  kraken: { name: "Kraken", fetch: fetchKraken },
  coinbase: { name: "Coinbase", fetch: fetchCoinbase },
  bybit: { name: "Bybit", fetch: fetchBybit },
  etoro: { name: "eToro", fetch: fetchEtoro },
};

export interface SyncResult {
  provider: Provider;
  name: string;
  ok: boolean;
  error?: string;
  /** Bank accounts the bank does not share with KontoMate: hidden and no longer fetched. */
  skipped?: string[];
  /** Per bank account: how money in / out was told apart (bank-payments.ts direction()). */
  directions?: Record<string, DirectionStats>;
  stored?: Record<string, unknown>;
}

export interface BankSession {
  id: number;
  session_id: string;
  name: string;
  institution: string | null;
  country: string | null;
  consent_expires_at: string | null;
  retry_after?: string | null; // the bank's limit for unattended reads was hit: background syncs wait until then
  accounts: {
    uid: string; name: string; currency: string; iban?: string | null; last_booked: string | null; synced_before?: boolean;
    /** Never read to the end with the ids of this version: read all of it once more. */
    needs_full_read?: boolean;
  }[];
}

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Banks give 90 days without the user confirming again; the 90th is refused by some. */
const MAX_DAYS_BACK = 89;
/** Payments can be booked late, on an earlier day. */
const OVERLAP_DAYS = 5;
/** The day to read from: a few days before the newest booked payment, or everything there is. */
function readFrom(a: BankSession["accounts"][number], daysBack: number): string {
  const oldest = isoDate(Date.now() - Math.min(daysBack, MAX_DAYS_BACK) * 864e5);
  if (a.needs_full_read || !a.last_booked) return oldest;
  const newest = Math.min(new Date(a.last_booked).getTime(), Date.now()); // some banks book into the future
  const from = isoDate(newest - OVERLAP_DAYS * 864e5);
  return from > oldest ? from : oldest;
}

async function store(db: Db, batch: SyncBatch) {
  return (await db.internal("sync.store", batch as unknown as Record<string, unknown>)) as Record<string, unknown>;
}

type Log = (m: string) => void;

/**
 * Notes a failed sync for the connection's card and the notification, and returns what they say. A failure nobody planned
 * for is most likely an answer in another shape than before: they say that, and the log says what happened.
 */
async function markError(
  { db, log, provider, externalId, name }: { db: Db; log: Log; provider: Provider; externalId: string; name: string },
  error: unknown, expired = false, retryAfterHours = 0,
) {
  const known = typeof error === "string" ? error : shownError(error);
  if (known === null) log(`sync ${name}: ${loggedError(error)}`);
  const message = known ?? `service_bad_answer:${name}`;
  try {
    await db.internal("sync.error", { provider, external_id: externalId, error: message, expired, retry_after_hours: retryAfterHours });
  } catch (e) {
    log(`sync ${name}: the error wasn't noted: ${loggedError(e)}`);
  }
  return message;
}

/** One account failed, the others were read. A code leaves no room for the account's name, so then the log has the reason. */
function accountError(account: string, error: unknown, log: Log): string {
  const said = shownError(error);
  if (said && !/^[a-z0-9_]+(:|$)/.test(said)) return `${account}: ${said}`;
  log(`sync, one account of the bank: ${loggedError(error)}`);
  return `sync_incomplete:${account}`;
}

/** Legal names a bank puts as the "payee" of its own card lines and fees. */
const BANK_SELF_NAMES: Record<string, string[]> = {
  postbank: ["Eurobank Bulgaria AD", "Eurobank Bulgaria", "Юробанк България АД"],
};
const selfNames = (institution: string | null, name: string) =>
  [institution, name, ...(BANK_SELF_NAMES[(institution || name).toLowerCase()] ?? [])].filter((n): n is string => !!n);

/** Sync one bank consent (all its accounts). What was read is stored, also when the bank stops answering in between. */
export async function syncBankSession(db: Db, env: Env, s: BankSession, daysBack: number, psu?: PsuContext, log: Log = console.error): Promise<SyncResult> {
  const name = s.institution || s.name;
  const failed = (error: string, more: Partial<SyncResult> = {}): SyncResult => ({ provider: "enable_banking", name, ok: false, error, ...more });
  const note = (error: unknown, expired = false, retryAfterHours = 0) =>
    markError({ db, log, provider: "enable_banking", externalId: s.session_id, name }, error, expired, retryAfterHours);
  // Only Enable Banking's session codes mean the consent is over. Another 401/403 (for example a problem with
  // the app's own key) is an error to fix, not a reason to ask every user to reconnect their bank.
  const noteStop = (error: unknown) => isBankRateLimited(error) ? note("eb_bank_rate_limited", false, BANK_RATE_LIMIT_HOURS) : note(error, isDeadSession(error));

  if (s.consent_expires_at && new Date(s.consent_expires_at) < new Date()) return failed(await note("bank_access_expired", true));
  // A background read after the bank's daily limit was hit: wait (Enable Banking: retry after 6 hours). With
  // the user present (PSU headers) the limit doesn't apply, so the Sync button always tries.
  if (!psu && s.retry_after && new Date(s.retry_after) > new Date()) return failed("eb_bank_rate_limited");
  try {
    const accounts: SyncAccount[] = [];
    const unknown: typeof s.accounts = [];
    // Read fine before, "unknown" now: the bank refused this time (Postbank answers so once its few reads a
    // day are used). Not hidden, data kept, retried at the next sync.
    const refused: typeof s.accounts = [];
    const directions: Record<string, DirectionStats> = {};
    const txRefused: string[] = [], cut: string[] = [];
    let stop: unknown = null;
    let failure: { account: string; error: unknown } | null = null;
    // Every account hidden (by the user, or unshared): nothing to read, and nothing to report as "not shared".
    if (!s.accounts.length) throw new ApiError("eb_no_accounts");
    for (const a of s.accounts) {
      const title = hideIbans(a.name), end = shortIban(a.iban)?.slice(2) ?? "", label = title.endsWith(end) ? title : `${title} ${end}`;
      const read = await fetchBankAccount(env, a, { from: readFrom(a, daysBack), upgrade: a.needs_full_read }, psu);
      if (read.account) {
        accounts.push(read.account);
        directions[label] = read.direction_stats;
      }
      if (read.transactions_refused) txRefused.push(label);
      if (read.cut) cut.push(label);
      if (!read.error) continue;
      if (stopsBank(read.error)) { stop = read.error; break; }
      if (!read.account && isUnknownAccount(read.error)) (a.synced_before ? refused : unknown).push(a);
      else failure ??= { account: title, error: read.error };
    }
    if (!accounts.length) {
      if (stop || failure) throw stop ?? failure?.error;
      // Every account refused: temporary if they were read before; otherwise the bank doesn't share them.
      throw new ApiError(refused.length ? "eb_bank_unavailable" : "eb_accounts_not_shared");
    }
    const stored = await store(db, {
      provider: "enable_banking",
      connection: { external_id: s.session_id, name: s.name, institution: s.institution, country: s.country, consent_expires_at: s.consent_expires_at },
      accounts,
      hidden_accounts: unknown.map((a) => a.uid),
      ignore_counterparties: selfNames(s.institution, s.name),
    });
    const more = { stored, skipped: unknown.map((a) => hideIbans(a.name)), directions };
    // Noted after storing, which marks the connection as fine.
    if (stop) return failed(await noteStop(stop), more);
    const problem = failure ? accountError(failure.account, failure.error, log)
      : refused.length ? "eb_bank_unavailable"
      : txRefused.length ? `eb_transactions_not_shared:${txRefused.join(", ")}`
      : cut.length ? `eb_history_incomplete:${cut.join(", ")}` : null;
    return problem ? failed(await note(problem), more) : { provider: "enable_banking", name, ok: true, ...more };
  } catch (error) {
    return failed(await noteStop(error));
  }
}

/** connectionId: one bank only (its id in connections), e.g. the Sync button on a bank's card. */
export async function runSync(db: Db, userEnv: Env, only?: Provider | null, psu?: PsuContext, connectionId?: number | null, log: Log = console.error): Promise<SyncResult[]> {
  const configured = configuredProviders(userEnv);
  const results: SyncResult[] = [];
  if (connectionId) only = "enable_banking";
  const want = (p: Provider) => configured[p] && (!only || only === p);

  if (want("enable_banking")) {
    const sessions = (await db.internal("connections.bank_sessions", connectionId ? { id: connectionId } : {})) as { items: BankSession[]; days_back?: number };
    for (const s of sessions.items ?? []) {
      results.push(await syncBankSession(db, userEnv, s, sessions.days_back ?? 90, psu, log));
    }
  }

  for (const [provider, { name, fetch: read }] of Object.entries(PLATFORM_READERS) as [PlatformProvider, (typeof PLATFORM_READERS)[PlatformProvider]][]) {
    if (!want(provider)) continue;
    const note = (error: unknown) => markError({ db, log, provider, externalId: "default", name }, error);
    try {
      const { incomplete, ...batch } = await read(userEnv);
      const stored = await store(db, batch);
      // Noted after storing, which marks the connection as fine.
      results.push(incomplete ? { provider, name, ok: false, error: await note(incomplete), stored } : { provider, name, ok: true, stored });
    } catch (error) {
      results.push({ provider, name, ok: false, error: await note(error) });
    }
  }
  return results;
}
