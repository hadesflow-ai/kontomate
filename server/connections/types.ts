/**
 * The connectors' settings: the user's own keys, under the names the connectors read (server/connections/keys.ts
 * fills them from the encrypted connections.json). Nothing here comes from the environment.
 */
export type Env = Partial<Record<
  | "BINANCE_API_KEY" | "BINANCE_API_SECRET" | "TRADING212_API_KEY" | "TRADING212_API_SECRET"
  | "IBKR_FLEX_TOKEN" | "IBKR_FLEX_QUERY_ID" | "KRAKEN_API_KEY" | "KRAKEN_API_SECRET"
  | "COINBASE_API_KEY_NAME" | "COINBASE_API_PRIVATE_KEY" | "BYBIT_API_KEY" | "BYBIT_API_SECRET" | "ETORO_API_KEY" | "ETORO_USER_KEY"
  | "ENABLE_BANKING_APP_ID" | "ENABLE_BANKING_PRIVATE_KEY" | "ENABLE_BANKING_REDIRECT_URL",
  string>>;

// Shape of one sync batch for api.internal("sync.store") (db/kontomate-api.sql).

export type AssetClass = "crypto" | "stock" | "etf" | "fund" | "bond" | "gold" | "silver" | "cash" | "other";

export interface SyncAsset {
  symbol: string;
  name: string;
  asset_class: AssetClass;
  currency: string;
  isin?: string | null;
  price_source?: "coingecko" | "twelvedata" | "metals" | "binance" | "provider" | "manual";
  price_symbol?: string | null;
  /** The user's own asset, never a shared market asset: something only they hold (an eToro copied investor). */
  private?: boolean;
}

export interface SyncHolding {
  asset: SyncAsset;
  quantity: number;
  avg_cost?: number | null;
  cost_currency?: string | null;
  provider_price?: number | null;
  provider_price_currency?: string | null;
  provider_value?: number | null;
  provider_value_currency?: string | null;
}

export interface SyncTransaction {
  /** The same every time the source lists this payment (bank-payments.ts). */
  external_id: string;
  /** Other ids this payment may be stored under: it was pending, or an older version chose its id differently. */
  old_ids?: string[];
  booked_at: string; // YYYY-MM-DD
  amount: number; // < 0 = money out
  /** false: the bank didn't say whether it is money in or out; the amount is positive, as the bank sent it. */
  direction_known?: boolean;
  currency: string;
  description?: string | null;
  counterparty?: string | null;
  is_pending?: boolean;
}

export interface SyncIncome {
  external_id: string;
  kind: "dividend" | "interest" | "staking" | "other";
  amount: number;
  currency: string;
  paid_at: string;
  symbol?: string | null;
  asset_class?: AssetClass;
}

export interface SyncAccount {
  external_id: string;
  name: string;
  kind: "bank" | "broker" | "exchange" | "manual";
  currency: string;
  iban?: string | null;
  balance?: { amount: number; currency: string; as_of?: string } | null;
  replace_holdings?: boolean;
  holdings?: SyncHolding[];
  transactions?: SyncTransaction[];
  /** YYYY-MM-DD: `transactions` is every payment the bank has from this day on. Missing: it may not be. */
  complete_from?: string;
  /**
   * How the transactions were read: 2 = to the end, with stable ids. 1 = the bank's list couldn't be read to the end,
   * so the next sync has to read it from the start again. Missing: no transactions this time.
   */
  sync_version?: 1 | 2;
  income?: SyncIncome[];
}

export interface SyncBatch {
  /** Something that only adds up over time (income) couldn't be read to the end: stored, then this code is shown on the connection. */
  incomplete?: string;
  provider: "enable_banking" | "binance" | "trading212" | "ibkr" | "kraken" | "coinbase" | "bybit" | "etoro";
  connection: {
    external_id: string;
    name: string;
    institution?: string | null;
    country?: string | null;
    consent_expires_at?: string | null;
  };
  accounts: SyncAccount[];
  /** Bank accounts (external ids) to hide and stop fetching: the bank does not share them. */
  hidden_accounts?: string[];
  /** Payee names that are the bank itself (Postbank card lines: "Eurobank Bulgaria AD"): stored as no payee. */
  ignore_counterparties?: string[];
  prices?: { symbol: string; asset_class: AssetClass; price: number; currency: string; change_24h_pct?: number | null }[];
}

export const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
};
