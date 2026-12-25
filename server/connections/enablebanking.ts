import type { Env } from "./types";
/**
 * Enable Banking (PSD2 account information) — https://enablebanking.com/docs/api/reference/
 *
 * Every call carries a short-lived RS256 JWT signed with the application's private key
 * (kid = application id). Flow:
 *   1. POST /auth      → URL where the user approves access in their bank
 *   2. bank redirects  → <redirect_url>?code=…&state=…
 *   3. POST /sessions  → session_id + the accounts the user shared
 *   4. GET  /accounts/{uid}/balances | /transactions  (until the consent expires)
 */
import { ApiError } from "./errors";
import { signJwtRs256 } from "./crypto";
import { newStats, toTransactions, type DirectionStats, type EbTransaction } from "./bank-payments";
import { hideIbans, shortIban } from "./iban";
import type { SyncAccount } from "./types";
import { num } from "./types";

const BASE = "https://api.enablebanking.com";

export function enableBankingConfigured(env: Env): boolean {
  return !!(env.ENABLE_BANKING_APP_ID && env.ENABLE_BANKING_PRIVATE_KEY);
}

async function token(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJwtRs256(
    env.ENABLE_BANKING_PRIVATE_KEY as string,
    { kid: env.ENABLE_BANKING_APP_ID },
    { iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 3600 },
  );
}

/**
 * PSU headers mark the user as present: real-time data and no 4-per-day PSD2 limit. Enable Banking wants all
 * of them (a read the user started) or none (a background read); a partial set is refused
 * (PSU_HEADER_NOT_PROVIDED), so without both values none is sent.
 */
export interface PsuContext {
  ip?: string | null;
  userAgent?: string | null;
}

/** An Enable Banking error: the HTTP status and the text error code (`error` in their ErrorResponse). */
type EbError = ApiError & { upstreamStatus?: number; upstreamCode?: string };

const upstreamCode = (error: unknown) => (error as EbError | null)?.upstreamCode ?? "";

/** The consent itself is over: expired, revoked by the user at the bank, closed, or unknown to Enable Banking. */
const DEAD_SESSION = new Set(["EXPIRED_SESSION", "REVOKED_SESSION", "CLOSED_SESSION", "SESSION_DOES_NOT_EXIST"]);
export function isDeadSession(error: unknown): boolean {
  return DEAD_SESSION.has(upstreamCode(error));
}

/**
 * The bank's limit for reads without the user present (usually 4 a day) is used up. It can't be avoided;
 * Enable Banking advises trying again after 6 hours.
 */
export const BANK_RATE_LIMIT_HOURS = 6;
export function isBankRateLimited(error: unknown): boolean {
  return upstreamCode(error) === "ASPSP_RATE_LIMIT_EXCEEDED" || (error as EbError | null)?.upstreamStatus === 429;
}

/** The consent is gone, the bank's limit is reached, or the app itself was refused: no use asking for the next account. */
export function stopsBank(error: unknown): boolean {
  return isDeadSession(error) || isBankRateLimited(error) || [401, 403].includes((error as EbError | null)?.upstreamStatus ?? 0);
}

async function eb<T>(env: Env, path: string, init: RequestInit = {}, psu?: PsuContext): Promise<T> {
  if (!enableBankingConfigured(env)) throw new ApiError("eb_not_configured", 503);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${await token(env)}`);
  if (init.body) headers.set("Content-Type", "application/json");
  if (psu?.ip && psu.userAgent) {
    headers.set("Psu-Ip-Address", psu.ip);
    headers.set("Psu-User-Agent", psu.userAgent.slice(0, 200));
  }
  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text for the error
  }
  if (!res.ok) {
    const d = data as { message?: string; error?: string; detail?: unknown } | null;
    const msg = d?.message || d?.error || text.slice(0, 200) || `HTTP ${res.status}`;
    const err = new ApiError(`Enable Banking: ${msg}`, 502) as EbError;
    err.upstreamStatus = res.status;
    if (typeof d?.error === "string" && /^[A-Z_]{3,60}$/.test(d.error)) err.upstreamCode = d.error;
    throw err;
  }
  return data as T;
}

/**
 * The bank does not serve this account through the consent: PSD2 RESOURCE_UNKNOWN ("The addressed
 * resource is unknown relative to the TPP"). Typical for an account the bank lists but that was not
 * linked to the application (restricted mode), or a card/deposit account without AIS.
 */
export function isUnknownAccount(error: unknown): boolean {
  if (isDeadSession(error)) return false; // SESSION_DOES_NOT_EXIST is a 404 too, but the whole consent is gone
  const status = (error as EbError).upstreamStatus;
  const message = error instanceof Error ? error.message : String(error);
  return status === 404 || ["ASPSP_ACCOUNT_NOT_ACCESSIBLE", "ACCOUNT_DOES_NOT_EXIST"].includes(upstreamCode(error))
    || /RESOURCE_UNKNOWN|ACCOUNT_NOT_ACCESSIBLE|unknown relative to the TPP/i.test(message);
}

export interface Aspsp {
  name: string;
  country: string;
  logo?: string;
  bic?: string;
  beta?: boolean;
  maximum_consent_validity?: number; // seconds
  psu_types?: string[];
}

export async function listAspsps(env: Env, country: string): Promise<Aspsp[]> {
  const data = await eb<{ aspsps: Aspsp[] }>(env, `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal&service=AIS`);
  return data.aspsps ?? [];
}

export async function startAuth(
  env: Env,
  opts: { aspspName: string; country: string; redirectUrl: string; state: string; validUntil: Date; language?: string },
): Promise<{ url: string }> {
  return eb<{ url: string }>(env, "/auth", {
    method: "POST",
    body: JSON.stringify({
      access: { valid_until: opts.validUntil.toISOString() },
      aspsp: { name: opts.aspspName, country: opts.country },
      state: opts.state,
      redirect_url: opts.redirectUrl,
      psu_type: "personal",
      language: opts.language || "en",
    }),
  });
}

export interface EbAccount {
  uid: string;
  name?: string | null;
  product?: string | null;
  details?: string | null;
  currency?: string | null;
  cash_account_type?: string | null;
  account_id?: { iban?: string | null } | null;
}

export interface EbSession {
  session_id: string;
  accounts: EbAccount[];
  aspsp: { name: string; country: string };
  access: { valid_until: string };
}

export function createSession(env: Env, code: string): Promise<EbSession> {
  return eb<EbSession>(env, "/sessions", { method: "POST", body: JSON.stringify({ code }) });
}

/**
 * Closes a consent at Enable Banking (the bank stops sharing data). True when it is closed now or was already
 * over (expired, revoked, closed, unknown); false when closing failed (network, Enable Banking or the bank
 * down), so the caller can say so instead of claiming the bank access is gone (security audit, 04.11.2026).
 */
export async function deleteSession(env: Env, sessionId: string): Promise<boolean> {
  try {
    await eb(env, `/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    return true;
  } catch (error) {
    if (isDeadSession(error) || (error as EbError).upstreamStatus === 404) return true;
    console.warn("Enable Banking delete session failed:", error);
    return false;
  }
}

/** Closes every consent in the list; the ones that failed (empty when all are closed). */
export async function closeSessions(env: Env, sessionIds: string[]): Promise<string[]> {
  const failed: string[] = [];
  for (const id of sessionIds) if (!(await deleteSession(env, id))) failed.push(id);
  return failed;
}

interface EbBalance {
  balance_amount: { amount: string; currency: string };
  balance_type: string;
  reference_date?: string | null;
}

// Preferred balance types: interim available → closing available → interim booked → closing booked → expected.
const BALANCE_ORDER = ["ITAV", "CLAV", "ITBD", "CLBD", "XPCD", "OPAV", "OPBD"];

/** The account's balance in its own currency: an account can hold several (Enable Banking then calls it "XXX"). */
async function balance(env: Env, uid: string, currency: string, psu?: PsuContext): Promise<SyncAccount["balance"]> {
  const data = await eb<{ balances: EbBalance[] }>(env, `/accounts/${encodeURIComponent(uid)}/balances`, {}, psu);
  const rank = (b: EbBalance) => {
    const type = BALANCE_ORDER.indexOf(b.balance_type), own = b.balance_amount.currency;
    return (own === currency ? 0 : own === "EUR" ? 100 : 200) + (type < 0 ? 99 : type);
  };
  const pick = [...(data.balances ?? [])].sort((a, b) => rank(a) - rank(b))[0];
  return pick ? { amount: num(pick.balance_amount.amount), currency: pick.balance_amount.currency } : null;
}

/** A person's 89 days are a few pages; this only stops a bank that never says "that was all". */
const MAX_PAGES = 300;
const MAX_WAITS = 5;

interface Listing { pages: EbTransaction[][]; complete: boolean; from: string | null }

/** Every page of the bank's list from a day on. `complete` is false when the bank never came to an end. */
async function listTransactions(env: Env, uid: string, dateFrom: string, psu?: PsuContext, strategy?: "longest"): Promise<Listing> {
  const pages: EbTransaction[][] = [];
  const keys = new Set<string>();
  let key: string | null = null, waits = 0;
  while (pages.length < MAX_PAGES) {
    const qs = new URLSearchParams({ date_from: dateFrom, ...(strategy ? { strategy } : {}), ...(key ? { continuation_key: key } : {}) });
    let data: { transactions?: EbTransaction[]; continuation_key?: string | null };
    try {
      data = await eb(env, `/accounts/${encodeURIComponent(uid)}/transactions?${qs}`, {}, psu);
    } catch (error) {
      // The account is younger than that, or the bank keeps less: ask for as much as there is.
      if (!pages.length && !strategy && upstreamCode(error) === "WRONG_TRANSACTIONS_PERIOD") return listTransactions(env, uid, dateFrom, psu, "longest");
      throw error;
    }
    const page = data.transactions ?? [];
    pages.push(page);
    key = data.continuation_key || null;
    if (!key) {
      const days = pages.flat().map((t) => (t.booking_date || t.value_date || t.transaction_date || "").slice(0, 10)).filter(Boolean).sort();
      return { pages, complete: true, from: strategy ? days[0] ?? null : dateFrom };
    }
    if (keys.has(key)) {
      // An empty page with a key means "not ready yet, ask again"; the same key after payments is a circle.
      if (page.length || ++waits > MAX_WAITS) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    keys.add(key);
  }
  return { pages, complete: false, from: null };
}

/** The bank's name for the account, never a full IBAN: that would store the number the app only keeps the end of. */
export function accountName(a: EbAccount): string {
  return hideIbans(a.name || a.product || a.details || "") || shortIban(a.account_id?.iban) || "Account";
}

/** What reading one account gave. */
export interface BankRead {
  /** What the bank answered, also when one half of it failed; null when nothing could be read. */
  account: SyncAccount | null;
  direction_stats: DirectionStats;
  /** Balance shared, transactions not. */
  transactions_refused: boolean;
  /** The bank never came to the end of its list. */
  cut: boolean;
  /** Why something is missing. */
  error?: unknown;
}

/** Balance + transactions for one bank account, shaped for sync.store. */
export async function fetchBankAccount(
  env: Env,
  account: { uid: string; name: string; currency: string; iban?: string | null },
  { from, upgrade = false }: { from: string; upgrade?: boolean },
  psu?: PsuContext,
): Promise<BankRead> {
  const stats = newStats();
  const own = account.currency && account.currency !== "XXX" ? account.currency : "EUR";
  // The balance and the transactions are separate permissions at some banks (Postbank: "Наличност" and
  // "Трансакции" per account on the consent screen), and either can fail alone: the other one is kept.
  const [bal, txs] = await Promise.allSettled([balance(env, account.uid, own, psu), listTransactions(env, account.uid, from, psu)]);
  const errors = [txs, bal].flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  if (errors.length === 2) {
    const error = errors.find(stopsBank) ?? errors.find((e) => !isUnknownAccount(e)) ?? errors[0];
    return { account: null, direction_stats: stats, transactions_refused: false, cut: false, error };
  }
  const refused = txs.status === "rejected" && isUnknownAccount(txs.reason);
  const list = txs.status === "fulfilled" ? txs.value : null;
  const money = bal.status === "fulfilled" ? bal.value : undefined;
  return {
    account: {
      external_id: account.uid,
      name: hideIbans(account.name),
      kind: "bank",
      currency: money?.currency || own,
      iban: shortIban(account.iban),
      balance: money,
      ...(list && { transactions: await toTransactions(list.pages, account, { upgrade, stats }), sync_version: list.complete ? 2 : 1 }),
      ...(list?.complete && list.from && { complete_from: list.from }),
    },
    direction_stats: stats,
    transactions_refused: refused,
    cut: !!list && !list.complete,
    error: refused ? undefined : errors[0],
  };
}
