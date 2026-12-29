import type { Env } from "../types";
/**
 * Coinbase (Advanced Trade API, CDP key with "View" permission only). Every account's balance (available +
 * on hold); prices come from CoinGecko through the Price Updater. A key that can trade or transfer is refused.
 * Auth: a fresh ES256 JWT per request (key name as kid / sub, uri "GET api.coinbase.com/<path>").
 * Docs: https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication
 */
import { ApiError } from "../errors";
import { call, refusal } from "../call";
import { b64urlFromBytes, b64urlFromString } from "../crypto";
import type { SyncBatch, SyncHolding } from "../types";
import { num } from "../types";

const HOST = "api.coinbase.com";
const FIAT = new Set(["EUR", "USD", "GBP", "CHF", "PLN", "CAD", "AUD", "JPY"]);

export function coinbaseConfigured(env: Env): boolean {
  return !!(env.COINBASE_API_KEY_NAME && env.COINBASE_API_PRIVATE_KEY);
}

// DER length (short or long form).
const derLen = (n: number) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const der = (tag: number, body: number[]) => [tag, ...derLen(body.length), ...body];

/**
 * The CDP secret is a SEC1 "EC PRIVATE KEY" PEM; WebCrypto imports PKCS#8, so wrap it:
 * SEQUENCE { INTEGER 0, SEQUENCE { id-ecPublicKey, prime256v1 }, OCTET STRING { SEC1 key } }.
 * A "PRIVATE KEY" (PKCS#8) PEM is used as is. Escaped "\n" (one-line secrets) are accepted.
 */
export function pkcs8FromPem(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, "\n");
  const body = text.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bytes = Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!/BEGIN EC PRIVATE KEY/.test(text)) return new Uint8Array(bytes);
  const algorithm = der(0x30, [
    ...der(0x06, [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]), // 1.2.840.10045.2.1 ecPublicKey
    ...der(0x06, [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]), // 1.2.840.10045.3.1.7 P-256
  ]);
  return new Uint8Array(der(0x30, [0x02, 0x01, 0x00, ...algorithm, ...der(0x04, bytes)]));
}

let cachedKey: { pem: string; key: CryptoKey } | null = null;
async function signingKey(pem: string): Promise<CryptoKey> {
  if (cachedKey?.pem === pem) return cachedKey.key;
  try {
    const key = await crypto.subtle.importKey("pkcs8", pkcs8FromPem(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    cachedKey = { pem, key };
    return key;
  } catch {
    throw new ApiError("coinbase_key_format", 400);
  }
}

export async function coinbaseJwt(env: Env, method: string, path: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const header = { alg: "ES256", kid: env.COINBASE_API_KEY_NAME, nonce, typ: "JWT" };
  const claims = { iss: "cdp", sub: env.COINBASE_API_KEY_NAME, nbf: now, exp: now + 120, uri: `${method} ${HOST}${path}` };
  const input = `${b64urlFromString(JSON.stringify(header))}.${b64urlFromString(JSON.stringify(claims))}`;
  // WebCrypto's ECDSA signature is already raw r||s, the JWT ES256 format.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await signingKey(env.COINBASE_API_PRIVATE_KEY as string), new TextEncoder().encode(input));
  return `${input}.${b64urlFromBytes(new Uint8Array(sig))}`;
}

async function get<T>(env: Env, path: string, query = ""): Promise<T> {
  const res = await call("Coinbase", `https://${HOST}${path}${query ? `?${query}` : ""}`, async () => ({
    headers: { Authorization: `Bearer ${await coinbaseJwt(env, "GET", path)}`, "User-Agent": "KontoMate (+https://kontomate.com)", Accept: "application/json" },
  }));
  if (res.status === 429) throw new ApiError("exchange_rate_limited", 502, true);
  const data = res.json<T & { message?: string; error?: string }>();
  if (!res.ok) throw refusal("Coinbase", data?.message || data?.error, res, { status: res.status === 401 ? 400 : 502 });
  if (!data) throw new ApiError("service_bad_answer:Coinbase", 502, true);
  return data;
}

interface Account { currency: string; available_balance?: { value: string }; hold?: { value: string } }

export async function fetchCoinbase(env: Env): Promise<SyncBatch> {
  const perms = await get<{ can_view?: boolean; can_trade?: boolean; can_transfer?: boolean }>(env, "/api/v3/brokerage/key_permissions");
  const risky = [perms.can_trade && "trade", perms.can_transfer && "transfer"].filter(Boolean);
  if (risky.length) throw new ApiError(`exchange_key_rights:Coinbase (${risky.join(", ")})`, 400);
  if (perms.can_trade !== false || perms.can_transfer !== false) throw new ApiError("exchange_rights_unknown:Coinbase", 400);

  const qty = new Map<string, number>();
  let cursor = "";
  for (let page = 0; ; page++) {
    if (page === 100) throw new ApiError("service_bad_answer:Coinbase", 502, true); // a list without an end
    const q = new URLSearchParams({ limit: "250", ...(cursor ? { cursor } : {}) }).toString();
    const data = await get<{ accounts?: Account[]; has_next?: boolean; cursor?: string }>(env, "/api/v3/brokerage/accounts", q);
    for (const a of data.accounts ?? []) {
      const amount = num(a.available_balance?.value) + num(a.hold?.value);
      if (amount) qty.set(a.currency.toUpperCase(), (qty.get(a.currency.toUpperCase()) ?? 0) + amount);
    }
    if (!data.has_next || !data.cursor) break;
    if (data.cursor === cursor) throw new ApiError("service_bad_answer:Coinbase", 502, true);
    cursor = data.cursor;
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
    provider: "coinbase",
    connection: { external_id: "default", name: "Coinbase", institution: "Coinbase" },
    accounts: [{ external_id: "wallet", name: "Coinbase", kind: "exchange", currency: "USD", holdings, replace_holdings: true }],
  };
}
