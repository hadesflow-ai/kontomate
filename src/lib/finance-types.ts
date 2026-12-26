// Response shapes of api.finance() methods (db/kontomate-api.sql). Numbers come back as JSON numbers.

export type Breakdown = Record<string, number>;

/** Money the totals leave out: a currency without an exchange rate, or a position without a price. */
export interface Unvalued {
  kind: "account" | "position" | "transactions";
  /** The account's name or the asset's symbol; null for transactions. */
  name: string | null;
  currency: string | null;
  count: number;
  reason: "no_rate" | "no_price";
}

export interface NetWorth {
  total_eur: number;
  cash_eur: number;
  investments_eur: number;
  by_class: Breakdown;
  by_platform: Breakdown;
  by_currency: Breakdown;
  /** Accounts and positions that aren't in the totals. */
  unvalued: Unvalued[];
}

export interface NotificationItem {
  id: number;
  created_at: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  delivered?: Record<string, boolean>;
}

export interface Goal {
  id: number;
  name: string;
  target_amount: number;
  currency: string;
  target_date: string | null;
  metric: "net_worth" | "investments" | "cash" | "manual";
  manual_current: number | null;
  current: number;
  /** How fast this goal's kind of money grows (average of the last ~90 days); null: not known yet, or a manual goal. */
  monthly_growth_eur: number | null;
  progress_pct: number | null;
  /** When it is reached at that pace; null: not within 50 years. */
  eta: string | null;
  needed_per_month: number | null;
}

/** dashboard.attention: at most 5, most important first. `name` is the first of `count` (seeded names go through displayName). */
export type AttentionItem = { link: string } & (
  | { code: "connection_broken"; params: { count: number; name: string; expired: boolean } }
  | { code: "consent_ending"; params: { count: number; name: string; date: string; days: number } }
  | { code: "direction_unknown"; params: { count: number } }
  | { code: "same_account"; params: { count: number; name: string } }
  | { code: "unvalued"; params: Unvalued }
  | { code: "transfers_suggested"; params: { count: number } }
  | { code: "budget_over"; params: { count: number; name: string; spent_eur: number; budget_eur: number; over_eur: number } }
  | { code: "uncategorized"; params: { count: number; month: string } }
);

export interface Overview {
  net_worth: NetWorth;
  /** Against a day 30 to 40 days ago; null when there is no figure from then. */
  change_30d_eur: number | null;
  change_30d_pct: number | null;
  history: { date: string; total: number; cash: number; investments: number }[];
  month: { period: string; income_eur: number; expenses_eur: number } & BudgetLimits;
  /** Accounts, positions and this month's transactions that aren't in the amounts above. */
  unvalued: Unvalued[];
  upcoming_investments: { id: number; name: string; platform: string; amount: number | null; quantity: number | null; currency: string; due_date: string; done: boolean }[];
  notifications_unread: number;
  latest_notifications: NotificationItem[];
  issues: { id: number; provider: string; name: string; status: string; last_error: string | null }[];
  goals: Goal[] | null;
  last_sync: string | null;
}

export interface Account {
  id: number;
  name: string;
  kind: "bank" | "credit_card" | "broker" | "exchange" | "manual";
  currency: string;
  iban: string | null;
  is_hidden: boolean;
  low_balance_threshold: number | null;
  /** The known balance (typed in or from the newest statement) and its day; the balance follows from it. */
  anchor_amount?: number | null;
  anchor_date?: string | null;
  /** Manual accounts and imported bank / credit card accounts. */
  balance_editable?: boolean;
  /** On an imported account: the connected account it also is. Both count until the user merges them. */
  same_as?: number | null;
  provider: string;
  platform: string;
  connection_id: number;
  connection_status: string;
  balance: number | null;
  balance_currency: string | null;
  balance_as_of: string | null;
  balance_eur: number | null;
  history: { date: string; amount: number }[];
}

export interface Transaction {
  id: number;
  account_id: number;
  account_name: string;
  platform: string;
  provider: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_eur: number | null;
  description: string | null;
  counterparty: string | null;
  category_id: number | null;
  category_name: string | null;
  category_kind: string | null;
  category_source: "rule" | "ai" | "user" | null;
  is_pending: boolean;
  note: string | null;
  /** The fields the user changed on a bank's or a statement's row; a sync leaves them alone. */
  edited?: ("booked_at" | "amount" | "description" | "counterparty")[];
  /** The bank didn't say whether this is money in or out: transactions.update { id, amount } answers it. */
  direction_unknown?: boolean;
  /** The other side of a linked transfer between own accounts, and its account. */
  transfer_peer_id?: number | null;
  transfer_account_name?: string | null;
}

/** One side of a suggested transfer (transfers.candidates). */
export interface TransferSide {
  id: number;
  account_id: number;
  account_name: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_eur: number | null;
  description: string | null;
  counterparty: string | null;
}

export interface TransferCandidate { out: TransferSide; in: TransferSide; days: number }

/** Statement coverage per bank account (imports.coverage), last 12 months. */
export interface CoverageAccount {
  account_id: number;
  account_name: string;
  platform: string;
  provider: string;
  currency: string;
  last_date: string | null;
  missing: number;
  months: { period: string; covered: boolean }[];
}

/** in_eur, out_eur: income and spending of the whole filter; a refund is less spending, transfers and pending rows don't count. */
export interface TransactionList {
  total: number;
  in_eur: number;
  out_eur: number;
  items: Transaction[];
}

export interface Category {
  id: number;
  name: string;
  kind: "expense" | "income" | "transfer";
  icon: string | null;
  color: string | null;
  monthly_budget: number | null;
  sort_order: number;
  is_archived: boolean;
  tx_count: number;
  month_total_eur: number;
}

/** The month's limits. Compare budget_eur (all limits together, 0 = none set) with limited_spent_eur, never with all spending. */
export interface BudgetLimits {
  budget_eur: number;
  /** Spent in categories that have a limit and aren't archived. */
  limited_spent_eur: number;
  /** The rest of the spending: no limit, archived or without a category. */
  unlimited_spent_eur: number;
}

export interface BudgetMonth {
  period: string;
  /** The month's transactions in a currency without a rate: in none of the amounts. */
  unvalued: Unvalued[];
  totals: { income_eur: number; expenses_eur: number; uncategorized_eur: number } & BudgetLimits;
  /** spent_eur is below 0 when a category got back more than was spent in it. */
  categories: { id: number; name: string; kind: string; icon: string | null; color: string | null; budget_eur: number | null; spent_eur: number; count: number }[];
  daily: { date: string; spent: number; count?: number }[];
  last_months: { period: string; income_eur: number; expenses_eur: number }[];
  plan: PlanTotals;
}

/** budget.daily: spending per day for the heatmap (only days with spending), and the years that have any. */
export interface BudgetDaily {
  from: string;
  to: string;
  days: { date: string; spent: number; count: number }[];
  years: number[];
}

export interface PlanTotals {
  income_monthly_eur: number;
  expenses_monthly_eur: number;
  investments_monthly_eur: number;
  free_monthly_eur: number;
}

export interface PlanItem {
  id: number;
  name: string;
  amount: number;
  currency: string;
  frequency: "weekly" | "monthly" | "quarterly" | "yearly";
  day_of_month: number | null;
  is_active: boolean;
  note: string | null;
  /** null: no exchange rate for its currency. */
  monthly_eur: number | null;
  category_id?: number | null;
  category_name?: string | null;
}

export interface PlanSummary {
  income: PlanItem[];
  expenses: PlanItem[];
  totals: PlanTotals;
}

export interface Holding {
  id: number;
  account_id: number;
  account_name: string;
  platform: string;
  provider: string;
  asset_id: number;
  symbol: string;
  name: string;
  asset_class: string;
  unit: "unit" | "g";
  price_source: string;
  quantity: number;
  avg_cost: number | null;
  cost_currency: string | null;
  price: number | null;
  price_currency: string | null;
  change_24h_pct: number | null;
  value: number | null;
  value_currency: string | null;
  value_eur: number | null;
  cost_eur: number | null;
  pnl_eur: number | null;
  pnl_pct: number | null;
  /** Why value_eur is null. */
  unvalued: Unvalued["reason"] | null;
  note: string | null;
  updated_at: string;
}

export interface Portfolio {
  items: Holding[];
  /** cost_eur and pnl_eur cover the positions that have both a value and a cost; unpriced: positions without a value. */
  totals: { value_eur: number; cost_eur: number; pnl_eur: number; unpriced: number };
  by_class: Breakdown;
  by_platform: Breakdown;
  by_currency: Breakdown;
  net_worth: NetWorth;
}

/** A position that isn't in a positions file (portfolio.import_check, portfolio.import_holdings). */
export type MissingPosition = Pick<Holding, "id" | "asset_id" | "symbol" | "name" | "asset_class" | "quantity" | "value_eur">;

/** portfolio.import_check: what importing a positions file would remove, unless it is sent with keep_missing. */
export interface PositionsCheck {
  held: number;
  positions: number;
  missing: MissingPosition[];
  missing_eur: number;
}

export interface InvestmentIncome {
  total_eur: number;
  by_kind: Breakdown;
  by_month: { period: string; amount_eur: number }[];
  by_asset: { symbol: string; amount_eur: number }[];
  items: { id: number; kind: string; paid_at: string; amount: number; currency: string; amount_eur: number; symbol: string | null; asset_name: string | null; platform: string }[];
}

export interface Asset {
  id: number;
  symbol: string;
  name: string;
  asset_class: string;
  currency: string;
  price_source: string;
  price_symbol: string | null;
  unit: "unit" | "g";
  price: number | null;
  price_currency: string | null;
  change_24h_pct: number | null;
}

export interface RecurringInvestment {
  id: number;
  name: string;
  platform: string;
  /** Fixed amount; null for a quantity-based investment (1 g of gold), whose cost follows the price. */
  amount: number | null;
  quantity: number | null;
  asset_unit: string | null;
  /** amount, or quantity × the latest price (null while there is no price). */
  estimated_amount: number | null;
  currency: string;
  day_of_month: number;
  remind_days_before: number;
  /** Reminders 3, 2 and 1 days before and on the day (instead of one, remind_days_before ahead). */
  remind_countdown?: boolean;
  is_active: boolean;
  note: string | null;
  asset_id: number | null;
  asset_symbol: string | null;
  asset_name: string | null;
  due_date: string;
  done_this_month: boolean;
  done_at: string | null;
  done_amount: number | null;
  done_quantity: number | null;
  /** The month was ticked off by an imported purchase document (e.g. a Tavex order). */
  done_from_document: boolean;
  history: { period: string; amount: number; quantity: number | null; done_at: string }[];
  total_invested: number;
  total_quantity: number | null;
}

export interface WatchItem {
  asset_id: number;
  symbol: string;
  name: string;
  asset_class: string;
  unit: "unit" | "g";
  price_source: string;
  price: number | null;
  currency: string | null;
  change_24h_pct: number | null;
  updated_at: string | null;
  history: { date: string; close: number }[];
  alerts: number;
  held: boolean;
}

export type AlertKind = "price_above" | "price_below" | "price_change_pct" | "budget_exceeded" | "large_expense" | "low_balance";

export interface AlertRule {
  id: number;
  kind: AlertKind;
  threshold: number;
  is_active: boolean;
  cooldown_hours: number;
  last_triggered_at: string | null;
  note: string | null;
  asset_id: number | null;
  asset_symbol: string | null;
  asset_name: string | null;
  asset_price: number | null;
  asset_currency: string | null;
  category_id: number | null;
  category_name: string | null;
  account_id: number | null;
  account_name: string | null;
  account_currency: string | null;
}

export interface DetectedSubscription {
  id: number;
  display_name: string;
  /** bill: rent, energy, phone, insurance, loan, fees. Follows the category of the payments. */
  kind: "subscription" | "bill";
  /** The account that pays it. */
  account_id: number | null;
  account_name: string | null;
  avg_amount: number;
  currency: string;
  avg_amount_eur: number | null;
  charges: number;
  first_seen: string;
  last_seen: string;
  next_expected: string | null;
  /** ended: its account has data for more than 35 days past the expected date, without a charge. ignored: hidden by the user. */
  status: "active" | "ended" | "ignored";
  /** The latest charge (avg_amount for bills found before 26.11.2026). */
  amount: number;
  amount_eur: number | null;
  last_amount: number | null;
  /** The price before it changed, and the first charge at the new price. */
  prev_amount: number | null;
  price_changed_at: string | null;
  /** missed: its account's data reaches past the expected date and no charge came. null: not active. */
  state: "missed" | "upcoming" | "later" | null;
}

export interface BillList {
  /** What the running subscriptions cost a month. */
  monthly_eur: number;
  /** What the running bills (rent, energy, phone, insurance…) cost a month. */
  bills_monthly_eur: number;
  /** Both together. */
  monthly_total_eur: number;
  upcoming_total_eur: number;
  missed_count: number;
  items: DetectedSubscription[];
}

export interface Connection {
  id: number;
  provider: string;
  external_id: string;
  name: string;
  status: "active" | "error" | "expired" | "revoked";
  institution: string | null;
  country: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  consent_expires_at?: string | null;
  accounts: { id: number; name: string; kind: string; currency: string; iban: string | null; is_hidden: boolean; balance: number | null; balance_currency: string | null; balance_as_of: string | null }[];
}

export interface ChatMessage {
  id: number | string;
  created_at: string;
  role: "user" | "assistant";
  content: string;
  attachments: { name: string; mime: string; preview?: string }[] | null;
  channel?: "app";
  pending?: boolean;
}

export interface Settings {
  settings: {
    monthly_report_enabled?: boolean;
    insights_enabled?: boolean;
    mcp_writes?: boolean;
    /** Settings > Appearance: show every menu section, whatever the welcome guide saved. */
    nav_show_all?: boolean;
    /** The user's first and last name as their banks write it, up to 5 spellings; the AI provider sees it when categorising. */
    own_names?: string[];
  };
  /** The confirmed e-mail of an account made by sign-up: notifications go there (null for a hand-made account). */
}

/** portfolio.purchases: one bought lot (Tavex order line, a hand-entered purchase or a "done" month). */
export interface Purchase {
  id: number;
  asset_id: number;
  symbol: string;
  name: string;
  unit: string;
  platform: string;
  ref: string | null;
  bought_at: string;
  quantity: number;
  total: number;
  currency: string;
  source: "document" | "manual" | "tick";
  unit_price: number;
}

/** transactions.import_check: the rows (from 0) the account already has, and those it probably has on another day. */
export interface ImportCheck {
  existing: number[];
  likely: number[];
}

/** transactions.import. skipped: rows the account had already; balance_kept: a newer balance was known. */
export interface ImportResult {
  inserted: number;
  skipped: number;
  account_id: number;
  balance_kept: boolean;
}
