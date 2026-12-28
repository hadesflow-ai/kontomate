import type { Env } from "../types";
/**
 * Binance (read-only API key). Spot + Simple Earn + Funding wallets, valued with
 * Binance's own USDT prices. A key that can trade, withdraw or transfer is refused.
 */
import { ApiError } from "../errors";
import { call as ask, refusal } from "../call";
import type { Answer } from "../../request";
import { hmacSha256Hex } from "../crypto";
import type { SyncBatch, SyncHolding } from "../types";
import { num } from "../types";

// Binance answers 403 when its firewall (WAF) blocks a request, usually for ~5 minutes and per IP. Cloudflare
// sends from shared IPs, so a signed call tries Binance's other API hosts before giving up; public market data
// comes from data-api.binance.vision, which doesn't count against the account.
const HOSTS = ["https://api.binance.com", "https://api-gcp.binance.com", "https://api1.binance.com", "https://api2.binance.com", "https://api3.binance.com", "https://api4.binance.com"];
const MARKET_HOSTS = ["https://data-api.binance.vision", ...HOSTS];
const HEADERS = { "User-Agent": "KontoMate (+https://kontomate.com)", Accept: "application/json" };
const STABLE = new Set(["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "DAI", "USDP"]);
const FIAT = new Set(["EUR", "USD", "GBP", "BGN", "TRY", "PLN", "RON"]);
/** Binance's codes for "not now": unknown or internal error, disconnected, too many requests, timeout, overloaded, closing, clock. */
const TEMPORARY = new Set([-1000, -1001, -1003, -1004, -1006, -1007, -1008, -1015, -1016, -1021]);

export function binanceConfigured(env: Env): boolean {
  return !!(env.BINANCE_API_KEY && env.BINANCE_API_SECRET);
}

/**
 * One Binance call over its hosts: a firewall block (403), a server error or a network failure moves on to the
 * next host; too many requests (429 / 418) stops at once; Binance's own error (JSON "msg") is returned as is.
 */
async function call<T>(hosts: string[], path: string, init: () => Promise<RequestInit & { query?: string }>): Promise<T> {
  let last: ApiError | null = null;
  for (const host of hosts) {
    const { query, ...req } = await init(); // signed calls need a fresh timestamp and signature per try
    let res: Answer;
    try {
      res = await ask("Binance", `${host}${path}${query ? `?${query}` : ""}`, req, { timeoutMs: 15_000, retry: false });
    } catch (e) {
      last = e as ApiError;
      continue;
    }
    if (res.status === 429 || res.status === 418) throw new ApiError("binance_rate_limited", 502, true);
    const data = res.json<T & { msg?: string; code?: number }>();
    if (res.ok && data !== null) return data;
    if (data?.msg) throw refusal("Binance", data.msg, res, { temporary: TEMPORARY.has(data.code ?? 0) });
    last = res.status === 403 ? new ApiError(`binance_blocked:${path}`, 502, true) : refusal("Binance", `HTTP ${res.status} (${path})`, res);
    if (res.status !== 403 && res.status < 500) break;
  }
  console.warn(`Binance ${path}: ${last?.message}`);
  throw last;
}

async function signed<T>(env: Env, path: string, method: "GET" | "POST" = "GET", params: Record<string, string> = {}): Promise<T> {
  return call<T>(HOSTS, path, async () => {
    const qs = new URLSearchParams({ ...params, recvWindow: "10000", timestamp: String(Date.now()) });
    qs.set("signature", await hmacSha256Hex(env.BINANCE_API_SECRET as string, qs.toString()));
    return { method, query: qs.toString(), headers: { ...HEADERS, "X-MBX-APIKEY": env.BINANCE_API_KEY as string } };
  });
}

async function publicGet<T>(path: string): Promise<T> {
  const [p, q] = path.split("?");
  return call<T>(MARKET_HOSTS, p, async () => ({ query: q, headers: HEADERS }));
}

/** What may be on besides reading; every other right is refused, also one Binance adds later. */
const HARMLESS = new Set(["enableReading", "enableFixReadOnly", "ipRestrict"]);

/** Throws unless the key is read-only. */
export async function assertReadOnlyKey(env: Env): Promise<void> {
  const r = await signed<Record<string, unknown>>(env, "/sapi/v1/account/apiRestrictions");
  const risky = Object.keys(r).filter((k) => r[k] === true && !HARMLESS.has(k));
  if (risky.length) throw new ApiError(`binance_key_rights:${risky.join(", ")}`, 400);
  if (r.enableReading !== true) throw new ApiError("exchange_rights_unknown:Binance", 400);
}

/** "LDBTC": savings in BTC ("LDO" is a coin). */
const isSavings = (asset: string) => asset.startsWith("LD") && asset.length > 3;

const EARN_PAGE = 100, MAX_EARN_PAGES = 50;
async function earnPositions<T>(env: Env, kind: "flexible" | "locked"): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    if (page > MAX_EARN_PAGES) throw new ApiError("service_bad_answer:Binance", 502, true); // a list without an end
    const r = await signed<{ rows?: T[]; total?: number }>(env, `/sapi/v1/simple-earn/${kind}/position`, "GET", { current: String(page), size: String(EARN_PAGE) });
    rows.push(...(r.rows ?? []));
    if ((r.rows?.length ?? 0) < EARN_PAGE || rows.length >= (r.total ?? Infinity)) return rows;
  }
}

export async function fetchBinance(env: Env): Promise<SyncBatch> {
  await assertReadOnlyKey(env);

  const qty = new Map<string, number>();
  const add = (asset: string, amount: number) => {
    if (!amount) return;
    const a = asset.toUpperCase();
    qty.set(a, (qty.get(a) ?? 0) + amount);
  };

  const account = await signed<{ balances: { asset: string; free: string; locked: string }[] }>(env, "/api/v3/account", "GET", { omitZeroBalances: "true" });

  // Earn / funding are optional: a key without those permissions still syncs spot. A failure that will pass stops the
  // sync instead: storing the rest would remove what is in that wallet.
  const optional = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.temporary) throw e;
      console.warn("Binance optional endpoint:", e.message);
      return null;
    }
  };
  // Flexible savings stand in two lists: as positions, and as "LDBTC" in the spot wallet. The larger amount counts, so
  // they count once, and none is lost when one of the lists doesn't have them.
  const flexible = new Map<string, number>();
  for (const r of await optional(() => earnPositions<{ asset: string; totalAmount: string }>(env, "flexible")) ?? []) {
    flexible.set(r.asset, (flexible.get(r.asset) ?? 0) + num(r.totalAmount));
  }
  for (const b of account.balances ?? []) {
    const amount = num(b.free) + num(b.locked);
    if (isSavings(b.asset)) flexible.set(b.asset.slice(2), Math.max(flexible.get(b.asset.slice(2)) ?? 0, amount));
    else add(b.asset, amount);
  }
  for (const [asset, amount] of flexible) add(asset, amount);
  const locked = await optional(() => earnPositions<{ asset: string; amount: string }>(env, "locked"));
  for (const r of locked ?? []) add(r.asset, num(r.amount));
  const funding = await optional(() => signed<{ asset: string; free: string; locked: string; freeze: string }[]>(env, "/sapi/v1/asset/get-funding-asset", "POST"));
  for (const f of funding ?? []) add(f.asset, num(f.free) + num(f.locked) + num(f.freeze));

  // Prices in USDT (≈ USD) for every held coin that has a USDT pair.
  const all = await publicGet<{ symbol: string; price: string }[]>("/api/v3/ticker/price");
  const priceMap = new Map(all.map((p) => [p.symbol, num(p.price)]));
  const pairs = [...qty.keys()].map((a) => `${a}USDT`).filter((s) => priceMap.has(s));
  const change = new Map<string, number>();
  if (pairs.length) {
    // Only symbols known to exist are requested — one unknown symbol fails the whole call.
    const stats = await publicGet<{ symbol: string; priceChangePercent: string }[]>(
      `/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(pairs))}`,
    ).catch(() => [] as { symbol: string; priceChangePercent: string }[]);
    for (const s of stats) change.set(s.symbol, num(s.priceChangePercent));
  }

  const holdings: SyncHolding[] = [];
  const prices: NonNullable<SyncBatch["prices"]> = [];
  for (const [asset, amount] of qty) {
    if (amount <= 0) continue;
    let price: number | null = null;
    let currency = "USD";
    if (STABLE.has(asset)) price = 1;
    else if (FIAT.has(asset)) { price = 1; currency = asset; }
    else if (priceMap.has(`${asset}USDT`)) price = priceMap.get(`${asset}USDT`)!;
    const value = price === null ? null : amount * price;
    if (value !== null && value < 0.5) continue; // dust
    holdings.push({
      asset: { symbol: asset, name: asset, asset_class: FIAT.has(asset) ? "cash" : "crypto", currency, price_source: "binance" },
      quantity: amount,
      provider_price: price,
      provider_price_currency: price === null ? null : currency,
    });
    if (price !== null && !FIAT.has(asset)) {
      prices.push({ symbol: asset, asset_class: "crypto", price, currency, change_24h_pct: change.get(`${asset}USDT`) ?? null });
    }
  }

  return {
    provider: "binance",
    connection: { external_id: "default", name: "Binance", institution: "Binance" },
    accounts: [{ external_id: "wallet", name: "Binance", kind: "exchange", currency: "USD", holdings, replace_holdings: true }],
    prices,
  };
}
