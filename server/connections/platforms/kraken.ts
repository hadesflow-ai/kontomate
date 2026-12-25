import type { Env } from "../types";
/**
 * Kraken (read-only API key: "Query Funds"). Balances of every wallet; prices come from CoinGecko through the
 * Price Updater (the coins are priced like any other), so no Kraken pair mapping is needed.
 * Kraken has no endpoint that lists a key's permissions, so the read-only check validates an empty order:
 * a key allowed to trade is refused. Docs: https://docs.kraken.com/api/docs/guides/spot-rest-auth
 */
import { ApiError } from "../errors";
import { call, refusal } from "../call";
import type { SyncBatch, SyncHolding } from "../types";
import { num } from "../types";

const BASE = "https://api.kraken.com";
const HEADERS = { "User-Agent": "KontoMate (+https://kontomate.com)", Accept: "application/json" };
const FIAT = new Set(["EUR", "USD", "GBP", "CHF", "CAD", "AUD", "JPY", "PLN"]);
// Kraken's legacy asset codes; staked / earn balances carry a suffix (DOT.S, ETH2.S, USD.HOLD, SOL.F…).
const CODES: Record<string, string> = {
  XXBT: "BTC", XBT: "BTC", XETH: "ETH", ETH2: "ETH", XXRP: "XRP", XXLM: "XLM", XLTC: "LTC", XETC: "ETC", XXMR: "XMR",
  XZEC: "ZEC", XXDG: "DOGE", XDG: "DOGE", XMLN: "MLN", XREP: "REP", ZEUR: "EUR", ZUSD: "USD", ZGBP: "GBP", ZCAD: "CAD",
  ZJPY: "JPY", ZAUD: "AUD", ZCHF: "CHF",
};

export function krakenConfigured(env: Env): boolean {
  return !!(env.KRAKEN_API_KEY && env.KRAKEN_API_SECRET);
}

/** "XXBT", "XBT.F", "ETH2.S", "USD.HOLD", "DOT28.S" (bonded for 28 days) → BTC, BTC, ETH, USD, DOT */
export function krakenAsset(code: string): string {
  const [base, suffix] = code.toUpperCase().split(".");
  if (suffix === "T") return code.toUpperCase(); // a tokenised share, not the coin of that name
  const coin = suffix ? base.replace(/^([A-Z]{2,})\d{2}$/, "$1") : base;
  return CODES[coin] ?? coin;
}

const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function krakenSign(secret: string, path: string, nonce: string, body: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce + body));
  const msg = new Uint8Array([...new TextEncoder().encode(path), ...new Uint8Array(hash)]);
  const key = await crypto.subtle.importKey("raw", unb64(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", key, msg));
}

let lastNonce = 0;

async function priv<T>(env: Env, method: string, params: Record<string, string> = {}): Promise<{ result?: T; error: string[] }> {
  const path = `/0/private/${method}`;
  const res = await call("Kraken", `${BASE}${path}`, async () => {
    // Strictly increasing, also for two calls in the same millisecond.
    lastNonce = Math.max(lastNonce + 1, Date.now() * 1000);
    const nonce = String(lastNonce);
    const body = new URLSearchParams({ nonce, ...params }).toString();
    return {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/x-www-form-urlencoded", "API-Key": env.KRAKEN_API_KEY as string,
        "API-Sign": await krakenSign(env.KRAKEN_API_SECRET as string, path, nonce, body) },
      body,
    };
  }, { retry: true });
  const data = res.json<{ result?: T; error?: string[] }>();
  const error = data?.error ?? [];
  if (res.status === 429 || error.some((e) => /Rate limit|Too many requests/i.test(e))) throw new ApiError("exchange_rate_limited", 502, true);
  if (!data || error.some((e) => /^EService:|Temporary lockout|Internal error|Invalid nonce/i.test(e))) throw refusal("Kraken", error.join(", "), res, { temporary: true });
  return { result: data.result, error };
}

/** What a key may do that only reads ("query-funds"); every other right is refused, also one Kraken adds later. */
const READS = /^(query[\s_-].+|export[\s_-]data|create[\s_-]ws[\s_-]token)$/i;

/**
 * Throws unless the key is read-only. Kraken lists a key's permissions; where that list isn't available, two probes
 * must each be refused for lack of permission:
 *   - validating an empty order (AddOrder validate=true): no trading rights;
 *   - fee information for a withdrawal (WithdrawInfo, which needs "Withdraw Funds"): no withdrawal rights.
 *     It only returns fee information and moves nothing; the withdrawal key name can't exist on any account.
 * Any other answer (success or a different error) means the key has the right, so it is refused.
 */
async function assertReadOnlyKey(env: Env): Promise<void> {
  const info = await priv<{ permissions?: unknown }>(env, "GetApiKeyInfo");
  const permissions = info.result?.permissions;
  if (Array.isArray(permissions)) {
    const risky = permissions.filter((p) => !READS.test(String(p)));
    if (risky.length) throw new ApiError(`exchange_key_rights:Kraken (${risky.join(", ").slice(0, 200)})`, 400);
    return;
  }
  const denied = (r: { error: string[] }) => r.error.some((e) => /Permission denied/i.test(e));
  const order = await priv(env, "AddOrder", { validate: "true" });
  if (!denied(order)) throw new ApiError("exchange_key_rights:Kraken", 400);
  const withdraw = await priv(env, "WithdrawInfo", { asset: "XBT", key: "kontomate-read-only-check", amount: "0.0001" });
  if (!denied(withdraw)) throw new ApiError("exchange_key_rights:Kraken", 400);
}

export async function fetchKraken(env: Env): Promise<SyncBatch> {
  const bal = await priv<Record<string, string>>(env, "Balance");
  if (bal.error.length) throw refusal("Kraken", bal.error.join(", "), { status: 200 }, { status: /Invalid key|Invalid signature|nonce/i.test(bal.error.join()) ? 400 : 502 });
  await assertReadOnlyKey(env);

  const qty = new Map<string, number>();
  for (const [code, amount] of Object.entries(bal.result ?? {})) {
    const a = krakenAsset(code);
    qty.set(a, (qty.get(a) ?? 0) + num(amount));
  }
  const holdings: SyncHolding[] = [];
  for (const [asset, amount] of qty) {
    if (amount <= 0) continue;
    const fiat = FIAT.has(asset);
    holdings.push({
      asset: { symbol: asset, name: asset, asset_class: fiat ? "cash" : "crypto", currency: fiat ? asset : "USD", price_source: fiat ? "provider" : "coingecko" },
      quantity: amount,
      provider_price: fiat ? 1 : null,
      provider_price_currency: fiat ? asset : null,
    });
  }
  return {
    provider: "kraken",
    connection: { external_id: "default", name: "Kraken", institution: "Kraken" },
    accounts: [{ external_id: "wallet", name: "Kraken", kind: "exchange", currency: "USD", holdings, replace_holdings: true }],
  };
}
