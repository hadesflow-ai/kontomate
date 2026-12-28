import type { Env } from "../types";
/**
 * Bybit (read-only API key). Unified Trading + Funding wallets; Bybit's own USD value per coin is kept as the
 * provider value, so a coin without a CoinGecko id still has a value. A key that is not read-only is refused.
 * Docs: https://bybit-exchange.github.io/docs/v5/guide (auth), /v5/user/apikey-info (readOnly).
 */
import { ApiError } from "../errors";
import { call, refusal } from "../call";
import { hmacSha256Hex } from "../crypto";
import type { SyncBatch, SyncHolding } from "../types";
import { num } from "../types";

/** Keys of bybit.com, and of Bybit's site for Europe: each knows only its own. */
const HOSTS = ["https://api.bybit.com", "https://api.bybit.eu"];
const RECV = "10000";
const INVALID_KEY = 10003, NO_PERMISSION = 10005;
/** HTTP status when a site doesn't serve the user's country. */
const BLOCKED = 403;
/** Server timeout, clock, too many requests, server error. */
const TEMPORARY = new Set([10000, 10002, 10006, 10016, 10018, 10429]);
const FIAT = new Set(["EUR", "USD", "GBP", "PLN", "TRY", "BRL"]);

export function bybitConfigured(env: Env): boolean {
  return !!(env.BYBIT_API_KEY && env.BYBIT_API_SECRET);
}

type BybitError = ApiError & { code?: number };

async function get<T>(env: Env, host: string, path: string, params: Record<string, string> = {}): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const res = await call("Bybit", `${host}${path}${query ? `?${query}` : ""}`, async () => {
    const ts = String(Date.now());
    const sign = await hmacSha256Hex(env.BYBIT_API_SECRET as string, ts + (env.BYBIT_API_KEY as string) + RECV + query);
    return { headers: { "User-Agent": "KontoMate (+https://kontomate.com)", Accept: "application/json",
      "X-BAPI-API-KEY": env.BYBIT_API_KEY as string, "X-BAPI-SIGN": sign, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": RECV } };
  });
  if (res.status === 429) throw new ApiError("exchange_rate_limited", 502, true);
  const data = res.json<{ retCode?: number; retMsg?: string; result?: T }>();
  if (!data) throw Object.assign(refusal("Bybit", `HTTP ${res.status} (${path})`, res, { temporary: res.status === BLOCKED }), { code: res.status });
  if (data.retCode !== 0) {
    const err = refusal("Bybit", data.retMsg || String(data.retCode), res, { status: data.retCode === INVALID_KEY || data.retCode === 10004 ? 400 : 502, temporary: TEMPORARY.has(data.retCode ?? 0) }) as BybitError;
    err.code = data.retCode;
    throw err;
  }
  return data.result as T;
}

/** The site that knows the key, with what the key may do. */
async function findSite(env: Env): Promise<{ host: string; readOnly?: number }> {
  let blocked: unknown = null;
  for (const host of HOSTS) {
    try {
      return { host, ...(await get<{ readOnly?: number }>(env, host, "/v5/user/query-api")) };
    } catch (e) {
      const { code } = e as BybitError;
      if (code === BLOCKED) blocked = e;
      else if (code !== INVALID_KEY) throw e;
    }
  }
  throw blocked ?? new ApiError("bybit_key_unknown", 400);
}

interface Coin { coin: string; walletBalance?: string; equity?: string; usdValue?: string; transferBalance?: string }

export async function fetchBybit(env: Env): Promise<SyncBatch> {
  const { host, readOnly } = await findSite(env);
  if (readOnly !== 1) throw new ApiError("exchange_key_rights:Bybit", 400);

  const qty = new Map<string, { amount: number; usd: number | null }>();
  const add = (coin: string, amount: number, usd: number | null) => {
    if (!amount) return;
    const cur = qty.get(coin.toUpperCase()) ?? { amount: 0, usd: 0 };
    qty.set(coin.toUpperCase(), { amount: cur.amount + amount, usd: usd === null || cur.usd === null ? null : cur.usd + usd });
  };
  const unified = await get<{ list?: { coin?: Coin[] }[] }>(env, host, "/v5/account/wallet-balance", { accountType: "UNIFIED" });
  for (const c of unified.list?.[0]?.coin ?? []) add(c.coin, num(c.walletBalance ?? c.equity), c.usdValue ? num(c.usdValue) : null);
  // Funding wallet: optional (some keys / regions have none). A failure that will pass stops the sync instead: storing
  // the rest would remove what is in that wallet.
  try {
    const fund = await get<{ balance?: Coin[] }>(env, host, "/v5/asset/transfer/query-account-coins-balance", { accountType: "FUND" });
    for (const c of fund.balance ?? []) add(c.coin, num(c.walletBalance), null);
  } catch (e) {
    if (!(e instanceof ApiError) || e.temporary) throw e;
    if ((e as BybitError).code !== NO_PERMISSION) console.warn("Bybit funding wallet:", e.message);
  }

  const holdings: SyncHolding[] = [];
  for (const [coin, { amount, usd }] of qty) {
    if (amount <= 0 || (usd !== null && usd < 0.5)) continue; // dust
    const fiat = FIAT.has(coin);
    holdings.push({
      asset: { symbol: coin, name: coin, asset_class: fiat ? "cash" : "crypto", currency: fiat ? coin : "USD", price_source: fiat ? "provider" : "coingecko" },
      quantity: amount,
      provider_price: fiat ? 1 : usd !== null ? usd / amount : null,
      provider_price_currency: fiat ? coin : usd !== null ? "USD" : null,
      provider_value: fiat ? amount : usd,
      provider_value_currency: fiat ? coin : usd !== null ? "USD" : null,
    });
  }
  return {
    provider: "bybit",
    connection: { external_id: "default", name: "Bybit", institution: "Bybit" },
    accounts: [{ external_id: "wallet", name: "Bybit", kind: "exchange", currency: "USD", holdings, replace_holdings: true }],
  };
}
