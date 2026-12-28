import type { Env } from "../types";
/**
 * Trading 212 public API (Invest / ISA accounts) — https://docs.trading212.com/api
 * Auth: HTTP Basic with API key + secret (older keys without a secret: the key alone).
 * Only GET endpoints are called; give the key read scopes only (account, portfolio, history).
 */
import { ApiError } from "../errors";
import { call, refusal } from "../call";
import type { AssetClass, SyncBatch, SyncHolding, SyncIncome } from "../types";
import { num } from "../types";

const BASE = "https://live.trading212.com";

export function trading212Configured(env: Env): boolean {
  return !!env.TRADING212_API_KEY;
}

function auth(env: Env): string {
  return env.TRADING212_API_SECRET
    ? `Basic ${btoa(`${env.TRADING212_API_KEY}:${env.TRADING212_API_SECRET}`)}`
    : (env.TRADING212_API_KEY as string);
}

/** `patient`: over the limit per minute, waits for the next one (a few times). */
async function get<T>(env: Env, path: string, patient = false): Promise<T> {
  for (let wait = 0; ; wait++) {
    const res = await call("Trading 212", `${BASE}${path}`, { headers: { Authorization: auth(env) } });
    if (res.status === 429) {
      if (!patient || wait === 3) throw new ApiError("t212_rate_limited", 429, true);
      const left = num(res.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
      await new Promise((r) => setTimeout(r, left > 0 && left < 60_000 ? left + 250 : 60_000));
      continue;
    }
    if (!res.ok) throw refusal("Trading 212", `HTTP ${res.status} ${res.text}`, res);
    const data = res.json<T>();
    if (!data) throw new ApiError("service_bad_answer:Trading 212", 502, true);
    return data;
  }
}

interface Summary {
  id: number;
  currency: string;
  totalValue: number;
  cash: { availableToTrade: number; inPies: number; reservedForOrders: number };
}

interface Position {
  instrument: { ticker: string; name: string; isin: string; currency: string };
  quantity: number;
  averagePricePaid: number;
  currentPrice: number;
  walletImpact: { currency: string; currentValue: number; totalCost: number; unrealizedProfitLoss: number };
}

interface Dividend {
  reference: string;
  ticker: string;
  amount: number;
  currency: string;
  paidOn: string;
  type: string;
}

/** "VWCEd_EQ" → "VWCE", "AAPL_US_EQ" → "AAPL". */
const displaySymbol = (ticker: string) => ticker.split("_")[0].replace(/[a-z]+$/, "") || ticker;

function assetClass(p: Position["instrument"]): AssetClass {
  const n = `${p.name}`.toUpperCase();
  if (/\b(ETF|UCITS|ETC)\b/.test(n)) return "etf";
  return "stock";
}

export async function fetchTrading212(env: Env): Promise<SyncBatch> {
  const summary = await get<Summary>(env, "/api/v0/equity/account/summary");
  const positions = await get<Position[]>(env, "/api/v0/equity/positions");

  const holdings: SyncHolding[] = positions.map((p) => ({
    asset: {
      symbol: displaySymbol(p.instrument.ticker),
      name: p.instrument.name || p.instrument.ticker,
      asset_class: assetClass(p.instrument),
      currency: p.instrument.currency,
      isin: p.instrument.isin || null,
      price_source: "provider",
    },
    quantity: num(p.quantity),
    // Cost and value in the account currency, so P/L includes FX.
    avg_cost: p.quantity ? num(p.walletImpact?.totalCost) / num(p.quantity) : null,
    cost_currency: p.walletImpact?.currency ?? summary.currency,
    provider_price: num(p.currentPrice),
    provider_price_currency: p.instrument.currency,
    provider_value: num(p.walletImpact?.currentValue),
    provider_value_currency: p.walletImpact?.currency ?? summary.currency,
  }));

  // Dividends, newest first: always to the oldest, because the next sync starts at the newest again. If that fails,
  // positions and cash are still worth storing.
  const income: SyncIncome[] = [];
  let path: string | null = "/api/v0/equity/history/dividends?limit=50";
  let incomplete = false;
  for (let page = 0; path; page++) {
    let data: { items?: Dividend[]; nextPagePath?: string | null };
    try {
      if (page === 200) throw new Error("too many pages");
      data = await get(env, path, true);
    } catch (e) {
      console.warn("Trading 212 dividends:", (e as Error).message);
      incomplete = true;
      break;
    }
    for (const d of data.items ?? []) {
      income.push({
        external_id: d.reference || `${d.ticker}-${d.paidOn}-${d.amount}`,
        kind: /interest/i.test(d.type ?? "") ? "interest" : "dividend",
        amount: num(d.amount),
        currency: d.currency || summary.currency,
        paid_at: String(d.paidOn).slice(0, 10),
        symbol: displaySymbol(d.ticker),
      });
    }
    path = data.nextPagePath ? (data.nextPagePath.startsWith("/") ? data.nextPagePath : `/${data.nextPagePath}`) : null;
  }

  const cash = num(summary.cash?.availableToTrade) + num(summary.cash?.inPies) + num(summary.cash?.reservedForOrders);
  return {
    provider: "trading212",
    connection: { external_id: "default", name: "Trading 212", institution: "Trading 212" },
    accounts: [{
      external_id: String(summary.id),
      name: "Trading 212 Invest",
      kind: "broker",
      currency: summary.currency,
      balance: { amount: cash, currency: summary.currency },
      holdings,
      replace_holdings: true,
      income,
    }],
    ...(incomplete ? { incomplete: "sync_incomplete:Trading 212" } : {}),
  };
}
