import type { Env } from "../types";
/**
 * eToro (public API, a "Read" user key). Positions grouped per instrument (stocks, ETFs, crypto), copy-trading
 * portfolios as one holding each, and the available cash. eToro's account currency is USD.
 * Headers: x-api-key (the public API key), x-user-key (the user's key), x-request-id (a UUID per request).
 * Docs: https://api-portal.etoro.com — GET /api/v1/trading/info/real/pnl, GET /api/v2/market-data/instruments.
 * eToro has no permissions endpoint: the key must be created with "Read" only.
 */
import { ApiError } from "../errors";
import { call, refusal } from "../call";
import type { AssetClass, SyncBatch, SyncHolding } from "../types";
import { num } from "../types";

const BASE = "https://public-api.etoro.com";

export function etoroConfigured(env: Env): boolean {
  return !!(env.ETORO_API_KEY && env.ETORO_USER_KEY);
}

async function get<T>(env: Env, path: string): Promise<T> {
  const res = await call("eToro", `${BASE}${path}`, () => ({
    headers: { "x-api-key": env.ETORO_API_KEY as string, "x-user-key": env.ETORO_USER_KEY as string, "x-request-id": crypto.randomUUID(),
      "User-Agent": "KontoMate (+https://kontomate.com)", Accept: "application/json" },
  }));
  if (res.status === 429) throw new ApiError("exchange_rate_limited", 502, true);
  const data = res.json<T & { message?: string; errorMessage?: string }>();
  if (!res.ok) throw refusal("eToro", data?.message || data?.errorMessage, res, { status: res.status === 401 || res.status === 403 ? 400 : 502 });
  if (!data) throw new ApiError("service_bad_answer:eToro", 502, true);
  return data;
}

// The docs' schema and example disagree on casing (instrumentID / instrumentId): read both.
type Row = Record<string, unknown>;
const pick = (o: Row | null | undefined, ...keys: string[]) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

interface Position { instrument: number; units: number; amount: number; pnl: number; openRate: number; closeRate: number | null; isBuy: boolean }
function position(p: Row): Position {
  const u = (p.unrealizedPnL ?? p.unrealizedPnl ?? null) as Row | null;
  return {
    instrument: num(pick(p, "instrumentID", "instrumentId")),
    units: num(pick(p, "units")),
    amount: num(pick(p, "amount")),
    pnl: num(pick(u, "pnL", "pnl") ?? pick(p, "pnL", "netProfit")),
    openRate: num(pick(p, "openRate")),
    closeRate: pick(u, "closeRate") !== undefined ? num(pick(u, "closeRate")) : null,
    isBuy: pick(p, "isBuy") !== false,
  };
}

const CLASS: Record<string, AssetClass> = { Stocks: "stock", ETF: "etf", Crypto: "crypto", Commodity: "other", Indices: "other", Currencies: "other", Forex: "other", Bonds: "bond" };

export async function fetchEtoro(env: Env): Promise<SyncBatch> {
  const data = await get<{ clientPortfolio?: Row }>(env, "/api/v1/trading/info/real/pnl");
  const pf = data.clientPortfolio ?? {};
  const positions = ((pf.positions as Row[]) ?? []).map(position).filter((p) => p.instrument && p.units);
  const mirrors = (pf.mirrors as Row[]) ?? [];

  // Instrument symbols, names and types (one call, up to 100 ids per page).
  const ids = [...new Set(positions.map((p) => p.instrument))];
  const meta = new Map<number, { symbol: string; name: string; type: string }>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const r = await get<{ results?: Row[] }>(env, `/api/v2/market-data/instruments?instrumentsIds=${chunk.join(",")}&pageSize=100`).catch((e: ApiError) => {
      if (e.temporary) throw e; // without the names every position would be stored anew, as "ETORO-1001"
      console.warn("eToro instruments:", e.message);
      return { results: [] as Row[] };
    });
    for (const x of r.results ?? []) {
      meta.set(num(pick(x, "instrumentId", "instrumentID")), { symbol: String(pick(x, "symbol") ?? ""), name: String(pick(x, "displayName") ?? ""), type: String(pick(x, "type") ?? "") });
    }
  }

  // One holding per instrument: units (short positions count negative), cost and value in USD.
  const byInstrument = new Map<number, { units: number; cost: number; value: number }>();
  for (const p of positions) {
    const cur = byInstrument.get(p.instrument) ?? { units: 0, cost: 0, value: 0 };
    byInstrument.set(p.instrument, { units: cur.units + (p.isBuy ? p.units : -p.units), cost: cur.cost + p.amount, value: cur.value + p.amount + p.pnl });
  }
  const holdings: SyncHolding[] = [];
  for (const [id, h] of byInstrument) {
    const m = meta.get(id);
    const symbol = (m?.symbol || `ETORO-${id}`).toUpperCase();
    const cls = CLASS[m?.type ?? ""] ?? "other";
    holdings.push({
      asset: { symbol, name: m?.name || symbol, asset_class: cls, currency: "USD", price_source: cls === "crypto" ? "coingecko" : "provider" },
      quantity: h.units,
      avg_cost: h.units ? h.cost / Math.abs(h.units) : null,
      cost_currency: "USD",
      provider_price: h.units ? h.value / Math.abs(h.units) : null,
      provider_price_currency: "USD",
      provider_value: h.value,
      provider_value_currency: "USD",
    });
  }
  // Copy-trading (CopyTrader / Smart Portfolios): one holding per copied investor or portfolio.
  for (const m of mirrors) {
    const ps = ((m.positions as Row[]) ?? []).map(position);
    const value = num(pick(m, "availableAmount")) + ps.reduce((s, p) => s + p.amount + p.pnl, 0);
    const invested = num(pick(m, "initialInvestment")) + num(pick(m, "depositSummary")) - num(pick(m, "withdrawalSummary"));
    const who = String(pick(m, "parentUsername") ?? pick(m, "mirrorID", "mirrorId") ?? "copy");
    holdings.push({
      // Private: which investor someone copies, and that portfolio's value, are theirs alone.
      asset: { symbol: `COPY-${who}`.toUpperCase().slice(0, 30), name: `eToro CopyTrader: ${who}`, asset_class: "fund", currency: "USD", price_source: "provider", private: true },
      quantity: 1,
      avg_cost: invested || null,
      cost_currency: "USD",
      provider_price: value,
      provider_price_currency: "USD",
      provider_value: value,
      provider_value_currency: "USD",
    });
  }

  return {
    provider: "etoro",
    connection: { external_id: "default", name: "eToro", institution: "eToro" },
    accounts: [{
      external_id: "real", name: "eToro", kind: "broker", currency: "USD",
      balance: { amount: num(pick(pf, "credit")), currency: "USD" },
      holdings, replace_holdings: true,
    }],
  };
}
