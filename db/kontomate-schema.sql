-- kontomate-schema.sql — KontoMate tables, views and seed data (on top of base-schema.sql).
--
-- Per-user tables: every per-user table carries user_id (DEFAULT api.uid(), the user
-- the API call runs for) and row-level security keeps each user to their own rows. Shared tables: assets
-- (market assets; a private one has owner_user_id), prices_latest, price_history, fx_rates, app_settings.
-- Money is NUMERIC + an ISO currency code everywhere; EUR is the reporting currency. Nothing is stored in leva: Bulgaria
-- has used the euro since 01.01.2026 (api.no_leva for what still comes in them, api.leva_to_euro for older data).
--
-- Idempotent: the app runs base-schema.sql, this file and kontomate-api.sql at every start (server/db.ts), so an
-- upgrade is simply the next start. Never put a destructive change here without a guard that makes it a no-op
-- the second time.

CREATE SCHEMA IF NOT EXISTS api;

-- The user the current API call runs for: set per transaction by api.finance / api.internal and the jobs
-- (api.as_user). NULL outside a call, so a query sees no per-user rows and an insert fails.
CREATE OR REPLACE FUNCTION api.uid() RETURNS bigint
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.user_id', true), '')::bigint $$;

-- Every per-user table: user_id, row-level security, index (applied at the end of this file).
CREATE OR REPLACE FUNCTION api.user_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY[
  'user_settings', 'connections', 'accounts', 'balance_snapshots', 'categories', 'category_rules', 'transactions',
  'holdings', 'investment_income', 'net_worth_snapshots', 'income_sources', 'planned_expenses', 'recurring_investments',
  'recurring_investment_log', 'purchases', 'vehicles', 'vehicle_costs', 'vehicle_reminders', 'properties',
  'property_costs', 'property_reminders', 'imported_files', 'goals', 'watchlist', 'alert_rules', 'notifications',
  'detected_subscriptions', 'monthly_reports', 'chat_messages', 'user_facts', 'usage_counters', 'assistant_actions',
  'transfer_rejections', 'cost_targets', 'deleted_transactions'] $$;

-- ---------------------------------------------------------------------------
-- Settings + security
-- ---------------------------------------------------------------------------

-- App-level settings, the same for every user. Per-user settings are in user_settings (defaults in
-- api.setting_defaults()).
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO app_settings (key, value) VALUES
  -- Unused since the desktop app (it was the hosted app's address); kept so old data stays valid.
  ('app_base_url', 'null')
ON CONFLICT (key) DO NOTHING;

-- language, monthly_report_enabled
CREATE TABLE IF NOT EXISTS user_settings (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- The desktop app has one user (id 1, role owner). The e-mail columns are left from the hosted version.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'admin'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (lower(email)) WHERE email IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Connections, accounts, balances, transactions
-- ---------------------------------------------------------------------------

-- One row per data source. Binance / Trading 212 / IBKR… have one row each per user (external_id 'default');
-- 'manual' holds hand-entered assets and cash; 'import' one row per bank or platform of imported statements.
CREATE TABLE IF NOT EXISTS connections (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  institution TEXT NULL,
  country TEXT NULL,
  last_synced_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT connections_provider_check CHECK (provider IN ('manual', 'import', 'enable_banking', 'binance', 'trading212', 'ibkr', 'kraken', 'coinbase', 'bybit', 'etoro')),
  CONSTRAINT connections_status_check CHECK (status IN ('active', 'error', 'expired', 'revoked'))
);

CREATE TABLE IF NOT EXISTS accounts (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  connection_id BIGINT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  iban TEXT NULL,
  is_hidden BOOLEAN NOT NULL DEFAULT false,
  low_balance_threshold NUMERIC(20,2) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT accounts_kind_check CHECK (kind IN ('bank', 'broker', 'exchange', 'manual')),
  CONSTRAINT accounts_connection_external_key UNIQUE (connection_id, external_id)
);
-- Only the country and the last 4 characters of an IBAN are kept (02.12.2026, data minimisation; api.short_iban).
UPDATE accounts SET iban = left(upper(replace(iban, ' ', '')), 2) || '…' || right(upper(replace(iban, ' ', '')), 4)
WHERE iban IS NOT NULL AND upper(replace(iban, ' ', '')) ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{8,30}$';
-- 0.1.2 named a bank's account by its full IBAN when the bank gave no other name. Only the account's own number in a bank
-- connection is shortened: any other name was typed by the user.
UPDATE accounts a SET name = a.iban FROM connections c
WHERE c.id = a.connection_id AND c.provider = 'enable_banking' AND upper(replace(a.name, ' ', '')) ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{8,30}$'
  AND a.iban = left(upper(replace(a.name, ' ', '')), 2) || '…' || right(upper(replace(a.name, ' ', '')), 4);

-- Daily cash balance per account (banks, broker cash). Latest row = current balance.
CREATE TABLE IF NOT EXISTS balance_snapshots (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  as_of DATE NOT NULL,
  amount NUMERIC(20,4) NOT NULL,
  currency TEXT NOT NULL,
  PRIMARY KEY (account_id, as_of)
);

CREATE TABLE IF NOT EXISTS categories (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  icon TEXT NULL,
  color TEXT NULL,
  monthly_budget NUMERIC(20,2) NULL,
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT categories_kind_check CHECK (kind IN ('expense', 'income', 'transfer'))
);

-- A new user's categories are created by api.seed_user() (kontomate-api.sql).
-- Connections (self-hosted app, 14.12.2026): besides imported and manual ones, a bank linked through the user's own
-- Enable Banking application and platforms read with the user's own read-only keys (server/connections/). The
-- keys stay in the local server's encrypted connections.json; the database only knows the connection.
-- (The hosted app was import-only from 27.11.2026; its connections had all become 'import' ones.)
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check;
ALTER TABLE connections ADD CONSTRAINT connections_provider_check CHECK (provider IN ('manual', 'import', 'enable_banking', 'binance', 'trading212', 'ibkr', 'kraken', 'coinbase', 'bybit', 'etoro'));
ALTER TABLE connections ADD COLUMN IF NOT EXISTS consent_expires_at TIMESTAMPTZ NULL;
ALTER TABLE connections ADD COLUMN IF NOT EXISTS retry_after TIMESTAMPTZ NULL;
DELETE FROM user_settings WHERE key = 'sync_days_back';

-- Archived categories are not offered when categorising (by hand or by the AI); their history stays.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false;

-- "Always put transactions whose text contains <pattern> in <category>" (made when the
-- user corrects a category). Applied before the AI categoriser.
CREATE TABLE IF NOT EXISTS category_rules (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  category_id BIGINT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- amount < 0 = money out, amount > 0 = money in (account currency).
CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  booked_at DATE NOT NULL,
  amount NUMERIC(20,4) NOT NULL,
  currency TEXT NOT NULL,
  description TEXT NULL,
  counterparty TEXT NULL,
  category_id BIGINT NULL REFERENCES categories(id) ON DELETE SET NULL,
  category_source TEXT NULL,
  is_pending BOOLEAN NOT NULL DEFAULT false,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT transactions_category_source_check CHECK (category_source IN ('rule', 'ai', 'user')),
  CONSTRAINT transactions_account_external_key UNIQUE (account_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_transactions_booked_at ON transactions(booked_at);
CREATE INDEX IF NOT EXISTS idx_transactions_category_id ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_transactions_uncategorized ON transactions(id) WHERE category_source IS NULL;

-- ---------------------------------------------------------------------------
-- Assets, holdings, prices
-- ---------------------------------------------------------------------------

-- price_source decides who refreshes prices_latest:
--   coingecko / twelvedata / metals  → the price job (server/jobs.ts), price_symbol = id at that source
--   binance / provider               → set by the platform sync
--   manual                           → typed by the user
-- unit: 'unit' (shares, coins) or 'g' (metals, priced per gram).
-- owner_user_id NULL = a market asset shared by everyone; set = a private asset of that user (manually priced).
CREATE TABLE IF NOT EXISTS assets (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id BIGINT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  asset_class TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  isin TEXT NULL,
  price_source TEXT NOT NULL DEFAULT 'provider',
  price_symbol TEXT NULL,
  unit TEXT NOT NULL DEFAULT 'unit',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT assets_class_check CHECK (asset_class IN ('crypto', 'stock', 'etf', 'fund', 'bond', 'gold', 'silver', 'cash', 'other')),
  CONSTRAINT assets_price_source_check CHECK (price_source IN ('coingecko', 'twelvedata', 'metals', 'binance', 'provider', 'manual')),
  CONSTRAINT assets_unit_check CHECK (unit IN ('unit', 'g'))
);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS owner_user_id BIGINT NULL REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_class_symbol_key;
CREATE UNIQUE INDEX IF NOT EXISTS assets_shared_symbol_key ON assets (asset_class, symbol) WHERE owner_user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS assets_private_symbol_key ON assets (owner_user_id, asset_class, symbol) WHERE owner_user_id IS NOT NULL;

INSERT INTO assets (symbol, name, asset_class, currency, price_source, price_symbol, unit) VALUES
  ('XAU', 'Злато (грам)', 'gold', 'EUR', 'metals', 'XAU', 'g'),
  ('XAG', 'Сребро (грам)', 'silver', 'EUR', 'metals', 'XAG', 'g'),
  ('BTC', 'Bitcoin', 'crypto', 'EUR', 'coingecko', 'bitcoin', 'unit'),
  ('ETH', 'Ethereum', 'crypto', 'EUR', 'coingecko', 'ethereum', 'unit')
ON CONFLICT (asset_class, symbol) WHERE owner_user_id IS NULL DO NOTHING;

-- One row per (account, asset). provider_* come from the platform (Trading 212 / IBKR
-- report the position value themselves); market prices come from prices_latest.
CREATE TABLE IF NOT EXISTS holdings (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  asset_id BIGINT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  quantity NUMERIC(30,10) NOT NULL,
  avg_cost NUMERIC(24,8) NULL,
  cost_currency TEXT NULL,
  provider_price NUMERIC(24,8) NULL,
  provider_price_currency TEXT NULL,
  provider_value NUMERIC(20,4) NULL,
  provider_value_currency TEXT NULL,
  note TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT holdings_account_asset_key UNIQUE (account_id, asset_id)
);

CREATE TABLE IF NOT EXISTS prices_latest (
  asset_id BIGINT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  price NUMERIC(24,8) NOT NULL,
  currency TEXT NOT NULL,
  change_24h_pct NUMERIC(12,4) NULL,
  source TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS price_history (
  asset_id BIGINT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  close NUMERIC(24,8) NOT NULL,
  currency TEXT NOT NULL,
  PRIMARY KEY (asset_id, day)
);

-- per_eur = units of <currency> for 1 EUR (ECB style). EUR→X: amount * per_eur; X→EUR: amount / per_eur.
CREATE TABLE IF NOT EXISTS fx_rates (
  currency TEXT PRIMARY KEY,
  per_eur NUMERIC(24,10) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO fx_rates (currency, per_eur) VALUES ('EUR', 1), ('USD', 1.08), ('USDT', 1.08), ('USDC', 1.08), ('GBP', 0.85)
ON CONFLICT (currency) DO NOTHING;
DELETE FROM fx_rates WHERE currency = 'BGN'; -- fixed for good, so api.to_eur knows it itself; 0.1.2 kept a row that a feed could change

CREATE TABLE IF NOT EXISTS investment_income (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  asset_id BIGINT NULL REFERENCES assets(id) ON DELETE SET NULL,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount NUMERIC(20,4) NOT NULL,
  currency TEXT NOT NULL,
  paid_at DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT investment_income_kind_check CHECK (kind IN ('dividend', 'interest', 'staking', 'other')),
  CONSTRAINT investment_income_account_external_key UNIQUE (account_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_investment_income_paid_at ON investment_income(paid_at);

-- One row per day, written by the daily job (server/jobs.ts). Drives the net-worth chart.
CREATE TABLE IF NOT EXISTS net_worth_snapshots (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  as_of DATE NOT NULL,
  total_eur NUMERIC(20,2) NOT NULL,
  cash_eur NUMERIC(20,2) NOT NULL,
  investments_eur NUMERIC(20,2) NOT NULL,
  by_class JSONB NOT NULL DEFAULT '{}',
  by_platform JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, as_of)
);

-- ---------------------------------------------------------------------------
-- Personal plan: income, planned expenses, recurring investments, goals
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS income_sources (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  frequency TEXT NOT NULL DEFAULT 'monthly',
  day_of_month INTEGER NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT income_sources_frequency_check CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  CONSTRAINT income_sources_day_check CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 31)
);

CREATE TABLE IF NOT EXISTS planned_expenses (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category_id BIGINT NULL REFERENCES categories(id) ON DELETE SET NULL,
  amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  frequency TEXT NOT NULL DEFAULT 'monthly',
  day_of_month INTEGER NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT planned_expenses_frequency_check CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  CONSTRAINT planned_expenses_day_check CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 31)
);

-- A recurring investment is a fixed amount (300 € into an ETF) or a fixed quantity of an asset
-- (1 g of gold): then amount is empty and the expected cost is quantity × the latest price.
CREATE TABLE IF NOT EXISTS recurring_investments (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  asset_id BIGINT NULL REFERENCES assets(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  amount NUMERIC(20,2) NULL,
  quantity NUMERIC(20,8) NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  day_of_month INTEGER NOT NULL,
  remind_days_before INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT true,
  note TEXT NULL,
  last_reminded_period TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recurring_investments_day_check CHECK (day_of_month BETWEEN 1 AND 28),
  CONSTRAINT recurring_investments_remind_check CHECK (remind_days_before BETWEEN 0 AND 7)
);
-- Countdown (02.12.2026, users asked): reminders 3, 2 and 1 days before and on the day, instead of the single
-- one remind_days_before days ahead.
ALTER TABLE recurring_investments ADD COLUMN IF NOT EXISTS remind_countdown BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS recurring_investment_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  recurring_investment_id BIGINT NOT NULL REFERENCES recurring_investments(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  amount NUMERIC(20,2) NOT NULL,
  done_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recurring_investment_log_period_check CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT recurring_investment_log_period_key UNIQUE (recurring_investment_id, period)
);

-- One bought lot: a purchase document (Tavex order, invoice) or a quantity-based recurring investment
-- marked done. It adds its quantity to the manual holding of that asset at the price actually paid.
-- ref (order / invoice number) stops the same document from being counted twice.
CREATE TABLE IF NOT EXISTS purchases (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  asset_id BIGINT NOT NULL REFERENCES assets(id),
  platform TEXT NOT NULL,
  ref TEXT NULL,
  line INTEGER NOT NULL DEFAULT 1,
  bought_at DATE NOT NULL,
  quantity NUMERIC(20,8) NOT NULL,
  total NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  recurring_investment_id BIGINT NULL REFERENCES recurring_investments(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'document',  -- document (imported file) | manual (entered by hand) | tick ("done" on a recurring month)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT purchases_quantity_check CHECK (quantity > 0),
  CONSTRAINT purchases_source_check CHECK (source IN ('document', 'manual', 'tick')),
  CONSTRAINT purchases_total_check CHECK (total >= 0)
);
DROP INDEX IF EXISTS purchases_platform_ref_key;
CREATE UNIQUE INDEX IF NOT EXISTS purchases_user_platform_ref_key ON purchases (user_id, lower(platform), ref, line) WHERE ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_purchases_asset ON purchases(asset_id, bought_at);

-- Added 25.10.2026 (quantity-based recurring investments + purchases); safe to re-run on older DBs.
ALTER TABLE recurring_investments ADD COLUMN IF NOT EXISTS quantity NUMERIC(20,8) NULL;
ALTER TABLE recurring_investments ALTER COLUMN amount DROP NOT NULL;
ALTER TABLE recurring_investment_log ADD COLUMN IF NOT EXISTS quantity NUMERIC(20,8) NULL;
ALTER TABLE recurring_investment_log ADD COLUMN IF NOT EXISTS purchase_id BIGINT NULL REFERENCES purchases(id) ON DELETE SET NULL;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'document';

-- Cars: what each one costs (bank payments filed by the categoriser, or typed in) and date reminders
-- (insurance every 3 months, vignette, inspection, yearly service…).
CREATE TABLE IF NOT EXISTS vehicles (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  plate TEXT NULL,
  make_model TEXT NULL,
  year INTEGER NULL,
  monthly_budget NUMERIC(20,2) NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  is_default BOOLEAN NOT NULL DEFAULT false,  -- bank payments for "the car" go to this one
  is_active BOOLEAN NOT NULL DEFAULT true,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vehicles_budget_check CHECK (monthly_budget IS NULL OR monthly_budget >= 0)
);
DROP INDEX IF EXISTS vehicles_one_default;
CREATE UNIQUE INDEX IF NOT EXISTS vehicles_one_default_per_user ON vehicles (user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS vehicle_costs (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  vehicle_id BIGINT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  spent_at DATE NOT NULL,
  amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  odometer INTEGER NULL,
  note TEXT NULL,
  transaction_id BIGINT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,  -- set when it came from the bank
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vehicle_costs_kind_check CHECK (kind IN ('fuel', 'insurance', 'casco', 'vignette', 'tires', 'service', 'repair', 'inspection', 'tax', 'parking', 'wash', 'fine', 'other')),
  CONSTRAINT vehicle_costs_amount_check CHECK (amount >= 0),
  CONSTRAINT vehicle_costs_odometer_check CHECK (odometer IS NULL OR odometer >= 0)
);
CREATE INDEX IF NOT EXISTS idx_vehicle_costs_vehicle ON vehicle_costs(vehicle_id, spent_at);

CREATE TABLE IF NOT EXISTS vehicle_reminders (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  vehicle_id BIGINT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NULL,
  due_date DATE NOT NULL,
  every_months INTEGER NULL,  -- NULL: once
  remind_days_before INTEGER NOT NULL DEFAULT 7,
  amount NUMERIC(20,2) NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_done DATE NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vehicle_reminders_kind_check CHECK (kind IN ('fuel', 'insurance', 'casco', 'vignette', 'tires', 'service', 'repair', 'inspection', 'tax', 'parking', 'wash', 'fine', 'other')),
  CONSTRAINT vehicle_reminders_every_check CHECK (every_months IS NULL OR every_months BETWEEN 1 AND 120),
  CONSTRAINT vehicle_reminders_days_check CHECK (remind_days_before BETWEEN 0 AND 60)
);

-- Properties: the home you live in, ones you rent out, others. Their costs (rent or mortgage, utilities,
-- fees, tax…; bank payments filed by the categoriser, or typed in), rent received, and date reminders.
CREATE TABLE IF NOT EXISTS properties (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  usage TEXT NOT NULL DEFAULT 'home',  -- home: own home · rented: you rent it · rental: you rent it out · other
  address TEXT NULL,
  monthly_budget NUMERIC(20,2) NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  is_default BOOLEAN NOT NULL DEFAULT false,  -- bank payments for the home go to this one
  is_active BOOLEAN NOT NULL DEFAULT true,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT properties_usage_check CHECK (usage IN ('home', 'rented', 'rental', 'other')),
  CONSTRAINT properties_budget_check CHECK (monthly_budget IS NULL OR monthly_budget >= 0)
);
DROP INDEX IF EXISTS properties_one_default;
CREATE UNIQUE INDEX IF NOT EXISTS properties_one_default_per_user ON properties (user_id) WHERE is_default;

-- Amounts are positive; kind rent_income is money received, every other kind is a cost.
CREATE TABLE IF NOT EXISTS property_costs (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  property_id BIGINT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  spent_at DATE NOT NULL,
  amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  note TEXT NULL,
  transaction_id BIGINT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT property_costs_kind_check CHECK (kind IN ('rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'repair', 'furnishing', 'cleaning', 'other', 'rent_income')),
  CONSTRAINT property_costs_amount_check CHECK (amount >= 0)
);
CREATE INDEX IF NOT EXISTS idx_property_costs_property ON property_costs(property_id, spent_at);

-- Which car or property a payee's bank payments go to (02.12.2026): set from a cost's edit dialog ("from now on,
-- payments to this payee go here"); without one they go to the default car / property.
CREATE TABLE IF NOT EXISTS cost_targets (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  merchant_key TEXT NOT NULL,
  vehicle_id BIGINT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  property_id BIGINT NULL REFERENCES properties(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cost_targets_one_check CHECK ((vehicle_id IS NULL) <> (property_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_targets_payee ON cost_targets(user_id, merchant_key, (vehicle_id IS NOT NULL));

CREATE TABLE IF NOT EXISTS property_reminders (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  property_id BIGINT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NULL,
  due_date DATE NOT NULL,
  every_months INTEGER NULL,
  remind_days_before INTEGER NOT NULL DEFAULT 7,
  amount NUMERIC(20,2) NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_done DATE NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT property_reminders_kind_check CHECK (kind IN ('rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'repair', 'furnishing', 'cleaning', 'other', 'rent_income')),
  CONSTRAINT property_reminders_every_check CHECK (every_months IS NULL OR every_months BETWEEN 1 AND 120),
  CONSTRAINT property_reminders_days_check CHECK (remind_days_before BETWEEN 0 AND 60)
);

-- Files already imported (SHA-256 of the bytes), so the same statement or invoice is never imported twice.
CREATE TABLE IF NOT EXISTS imported_files (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  kind TEXT NOT NULL,
  platform TEXT NULL,
  file_name TEXT NOT NULL,
  rows INTEGER NOT NULL DEFAULT 0,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT imported_files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT imported_files_kind_check CHECK (kind IN ('transactions', 'holdings', 'purchases'))
);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recurring_investments_amount_or_quantity') THEN
    ALTER TABLE recurring_investments ADD CONSTRAINT recurring_investments_amount_or_quantity
      CHECK (amount IS NOT NULL OR (quantity IS NOT NULL AND asset_id IS NOT NULL));
  END IF;
END $$;

-- metric: what "current amount" means — net_worth / investments / cash (computed) or manual.
CREATE TABLE IF NOT EXISTS goals (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  target_date DATE NULL,
  metric TEXT NOT NULL DEFAULT 'net_worth',
  manual_current NUMERIC(20,2) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT goals_metric_check CHECK (metric IN ('net_worth', 'investments', 'cash', 'manual'))
);

-- ---------------------------------------------------------------------------
-- Markets, alerts, notifications
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS watchlist (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  asset_id BIGINT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, asset_id)
);

-- Evaluated by the hourly job (server/jobs.ts).
--   price_above / price_below  asset_id + threshold (asset currency)
--   price_change_pct           asset_id + threshold (|24h change| in %)
--   budget_exceeded            category_id (NULL = whole monthly budget) + threshold (% of budget, e.g. 100)
--   large_expense              threshold (EUR, one transaction)
--   low_balance                account_id + threshold (account currency)
CREATE TABLE IF NOT EXISTS alert_rules (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  asset_id BIGINT NULL REFERENCES assets(id) ON DELETE CASCADE,
  category_id BIGINT NULL REFERENCES categories(id) ON DELETE CASCADE,
  account_id BIGINT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  threshold NUMERIC(24,8) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  cooldown_hours INTEGER NOT NULL DEFAULT 24,
  last_triggered_at TIMESTAMPTZ NULL,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT alert_rules_kind_check CHECK (kind IN ('price_above', 'price_below', 'price_change_pct', 'budget_exceeded', 'large_expense', 'low_balance'))
);

-- A new user's default alerts (a large single expense, going over the whole budget) come from api.seed_user().

-- dedupe_key stops the same event from notifying twice (e.g. 'recurring:3:2026-11').
-- delivered records which channels got it ({"email": true}). Every notification also shows in the app.
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT NULL,
  read_at TIMESTAMPTZ NULL,
  dedupe_key TEXT NULL,
  delivered JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications(created_at);

-- Recurring charges found in bank transactions (KontoMate - Daily Jobs).
CREATE TABLE IF NOT EXISTS detected_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  merchant_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avg_amount NUMERIC(20,2) NOT NULL,
  currency TEXT NOT NULL,
  charges INTEGER NOT NULL,
  first_seen DATE NOT NULL,
  last_seen DATE NOT NULL,
  next_expected DATE NULL,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT detected_subscriptions_status_check CHECK (status IN ('active', 'ignored'))
);

CREATE TABLE IF NOT EXISTS monthly_reports (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  content TEXT NOT NULL,
  stats JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, period),
  CONSTRAINT monthly_reports_period_check CHECK (period ~ '^[0-9]{4}-[0-9]{2}$')
);

-- ---------------------------------------------------------------------------
-- Assistant
-- ---------------------------------------------------------------------------

-- What the UI shows. attachments holds metadata only, never file data.
CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments JSONB NULL,
  channel TEXT NOT NULL DEFAULT 'app',
  CONSTRAINT chat_messages_role_check CHECK (role IN ('user', 'assistant')),
  CONSTRAINT chat_messages_channel_check CHECK (channel IN ('app'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at ON chat_messages(created_at);

-- Long-term facts the assistant remembers about the user ("цел: 50 000 € до 2028").
CREATE TABLE IF NOT EXISTS user_facts (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  fact TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Platform keys were removed on 27.11.2026 (import only): the stored, encrypted keys are deleted with the table.
DROP TABLE IF EXISTS platform_credentials;

-- What the assistant proposes to change (security audit lead 11, 05.11.2026): its write tools only add a row
-- here; nothing changes until the user presses Confirm in the app (assistant.confirm runs the stored method).
-- So text from a bank transaction, a photo or a document can't make the assistant change data on its own.
CREATE TABLE IF NOT EXISTS assistant_actions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  params JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ NULL,
  CONSTRAINT assistant_actions_method_check CHECK (method IN ('transactions.add', 'recurring.mark_done', 'alerts.upsert', 'facts.add')),
  CONSTRAINT assistant_actions_status_check CHECK (status IN ('pending', 'done', 'dismissed'))
);

-- How often a user has used something limited (security audit, 05.11.2026): AI calls, syncs, platform key
-- checks. One row per user, kind and hour or day (usage.take); old rows are dropped as new ones come.
CREATE TABLE IF NOT EXISTS usage_counters (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  bucket TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind, bucket)
);

-- ---------------------------------------------------------------------------
-- Transfers, statement coverage, bills, insights (26.11.2026; ideas from the Sure app)
-- ---------------------------------------------------------------------------

-- Transfer matching: money out of one own account and the same money into another, linked by the owner
-- (transfers.link). Both rows point at each other and get a transfer category, so neither counts as
-- spending or income. A suggested pair the owner turned down is remembered, so it is never offered again.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS transfer_peer_id BIGINT NULL REFERENCES transactions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_transfer_peer ON transactions(transfer_peer_id) WHERE transfer_peer_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS transfer_rejections (
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  out_id BIGINT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  in_id BIGINT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, out_id, in_id)
);

-- The later files that have this row too (overlapping statements): when the file that brought it is undone, it goes to one of them.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS also_in BIGINT[] NOT NULL DEFAULT '{}';

-- Until 25.12.2026 a deleted category left its rows marked as categorised, so no rule and no AI looked at them again,
-- and a linked transfer without its category counted as income and spending.
UPDATE transactions t SET category_id = (SELECT c.id FROM categories c WHERE c.user_id = t.user_id AND c.kind = 'transfer'
  ORDER BY c.name = 'Вътрешен превод' DESC, c.is_archived, c.sort_order, c.id LIMIT 1) WHERE t.category_id IS NULL AND t.transfer_peer_id IS NOT NULL;
UPDATE transactions SET category_source = NULL WHERE category_id IS NULL AND category_source IS NOT NULL AND transfer_peer_id IS NULL;

-- Bank rows and the user's own changes (25.12.2026). edited: the fields the user changed, which a sync leaves alone;
-- bank_values: what the bank says for those fields, so the row is still recognised as its payment.
-- direction_unknown: the bank didn't say whether it is money in or out (stored as in, and in no total until the user or the bank says).
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edited TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bank_values JSONB NULL;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS direction_unknown BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_transactions_direction_unknown ON transactions(user_id) WHERE direction_unknown;
-- 0: the bank's list was never read to its end (the account may hold rows of 0.1.2: repeats, wrong signs);
-- 1: it was, but the last list was cut short; 2: complete. Below 2 the next sync reads everything there is.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS sync_version INT NOT NULL DEFAULT 0;
-- Bank rows the user deleted, so the next sync doesn't bring them back (api.store_bank_rows). txt: a hash of the text.
CREATE TABLE IF NOT EXISTS deleted_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL DEFAULT api.uid() REFERENCES users(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  booked_at DATE NOT NULL,
  amount NUMERIC(20,4) NOT NULL,
  currency TEXT NOT NULL,
  txt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_deleted_transactions_account ON deleted_transactions(account_id);

-- Statement coverage: the account and the dates a statement import covered (first and last row), so the
-- Import page can show which months of each account have a statement and which are missing.
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS account_id BIGINT NULL REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS period_from DATE NULL;
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS period_to DATE NULL;

-- Undo an import (27.11.2026): every transaction and purchase lot a file added points at that file, so
-- imports.undo removes exactly what it added. Rows imported before this have no link (NULL).
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS import_id BIGINT NULL REFERENCES imported_files(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_import ON transactions(import_id) WHERE import_id IS NOT NULL;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS import_id BIGINT NULL REFERENCES imported_files(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_purchases_import ON purchases(import_id) WHERE import_id IS NOT NULL;
-- Positions too, since a platform's files can add up (portfolio.import_holdings, keep_missing).
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS import_id BIGINT NULL REFERENCES imported_files(id) ON DELETE SET NULL;
UPDATE holdings h SET import_id = f.id FROM imported_files f
WHERE h.import_id IS NULL AND f.kind = 'holdings' AND f.user_id = h.user_id AND h.updated_at = f.imported_at
  AND coalesce(f.account_id, h.account_id) = h.account_id;
-- Rows from before the link: a save is one database transaction, so its rows and its file share now().
UPDATE transactions t SET import_id = f.id FROM imported_files f
WHERE t.import_id IS NULL AND f.kind = 'transactions' AND f.user_id = t.user_id AND t.created_at = f.imported_at
  AND (t.external_id LIKE 'import-%' OR t.external_id LIKE 'merged-%');
UPDATE purchases pu SET import_id = f.id FROM imported_files f
WHERE pu.import_id IS NULL AND pu.source = 'document' AND f.kind = 'purchases' AND f.user_id = pu.user_id
  AND pu.created_at = f.imported_at AND lower(pu.platform) = lower(f.platform);

-- Credit cards (26.11.2026): an account of kind credit_card holds the card's purchases (money out) and its
-- top-ups (money in, usually a transfer from another own account). Its balance is negative: what is owed.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_kind_check' AND pg_get_constraintdef(oid) LIKE '%credit_card%') THEN
    ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_kind_check;
    ALTER TABLE accounts ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('bank', 'credit_card', 'broker', 'exchange', 'manual'));
  END IF;
END $$;
-- Balance anchor of a cash, hand-added or imported account: the balance the owner typed in (a card: minus what
-- is owed) on a date. From then on the balance follows the transactions (api.roll_balance).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS anchor_amount NUMERIC(20,4) NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS anchor_date DATE NULL;
-- Typed for an earlier day: the balance at the end of that day, whenever its transactions come in.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS anchor_day_end BOOLEAN NOT NULL DEFAULT false;
-- A statement's closing balance is an anchor too; it sits on the file, so undoing the file brings back the
-- balance known before it (api.anchor).
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS closing_amount NUMERIC(20,4) NULL;
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS closing_date DATE NULL;
ALTER TABLE imported_files ADD COLUMN IF NOT EXISTS closing_seq BIGINT NULL;
-- *_seq: the moment of an anchor, so rows of its own day count when they were added after it. It comes from the
-- transactions' id counter (later rows have higher ids), so a computer clock that jumps can't hide a row.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'accounts' AND column_name = 'anchor_seq') THEN
    ALTER TABLE accounts ADD COLUMN anchor_seq BIGINT NULL;
    ALTER TABLE accounts ALTER COLUMN anchor_amount TYPE NUMERIC(20,4);
    UPDATE accounts SET anchor_seq = nextval('transactions_id_seq'), anchor_day_end = anchor_date < current_date WHERE anchor_date IS NOT NULL;
    -- Up to 0.1.2 a cash balance was a number that no transaction moved. It stays exactly what it is and counts
    -- new transactions from today on.
    UPDATE accounts a SET anchor_date = current_date, anchor_seq = nextval('transactions_id_seq'),
      anchor_amount = b.amount - coalesce((SELECT sum(t.amount) FROM transactions t
        WHERE t.account_id = a.id AND NOT t.is_pending AND t.booked_at > current_date), 0)
    FROM connections c, (SELECT DISTINCT ON (account_id) account_id, amount FROM balance_snapshots ORDER BY account_id, as_of DESC) b
    WHERE c.id = a.connection_id AND b.account_id = a.id AND a.anchor_date IS NULL
      AND (c.provider = 'manual' OR (c.provider = 'import' AND a.kind IN ('bank', 'credit_card')));
  END IF;
END $$;
-- Someone may go back to 0.1.2 for a while and update again. Its accounts.set_balance keeps a cash count only as the
-- balance of that day, and any other balance without its moment. The database notes both here as this version counts,
-- or it would forget the one and count rows of that day twice on top of the other. This version's own set_balance
-- stores the moment itself and leaves the balance to api.roll_balance.
CREATE OR REPLACE FUNCTION api.note_old_set_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE callers text;
BEGIN
  GET DIAGNOSTICS callers = PG_CONTEXT;
  IF callers NOT LIKE '%api.f_accounts\_\_set\_balance(%' OR callers LIKE '%api.roll\_balance(%' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'balance_snapshots' THEN
    UPDATE accounts SET anchor_amount = NEW.amount, anchor_date = NEW.as_of, anchor_seq = nextval('transactions_id_seq'), anchor_day_end = false WHERE id = NEW.account_id;
  ELSIF NEW.anchor_seq IS NOT DISTINCT FROM OLD.anchor_seq THEN
    NEW.anchor_seq := nextval('transactions_id_seq');
    NEW.anchor_day_end := NEW.anchor_date < current_date;
    -- The closing balance of a statement whose last payments were in leva (api.keep_payment_in_euro).
    IF NEW.currency = 'EUR' AND NEW.anchor_date::text <= current_setting('app.leva_to', true) THEN NEW.anchor_amount := api.no_leva(NEW.anchor_amount, 'BGN'); END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER note_old_set_balance BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION api.note_old_set_balance();
CREATE OR REPLACE TRIGGER note_old_set_balance AFTER INSERT OR UPDATE ON balance_snapshots FOR EACH ROW EXECUTE FUNCTION api.note_old_set_balance();

-- 0.1.2 also knows leva, while here all is in euros (api.leva_to_euro). What it adds in them becomes euros at the next
-- update. But its sync writes the amount of a payment it knows again without the currency: such a payment is turned into
-- euros first, or 100 leva would be 100 euros.
CREATE OR REPLACE FUNCTION api.keep_payment_in_euro() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND currency = 'BGN') THEN RETURN NEW; END IF; -- an account it made itself
  PERFORM set_config('app.leva_to', greatest(NEW.booked_at::text, current_setting('app.leva_to', true)), true);
  IF EXISTS (SELECT 1 FROM transactions WHERE account_id = NEW.account_id AND external_id = NEW.external_id AND currency = 'EUR') THEN
    NEW.amount := api.no_leva(NEW.amount, 'BGN'); NEW.currency := 'EUR';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER keep_euro BEFORE INSERT ON transactions FOR EACH ROW WHEN (NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_payment_in_euro();
-- And what other amounts take their currency from stays in euros, with its own amount (the trigger's argument): an account
-- for its limits, an investment for what was paid so far, a car or a home for its reminders, a price for its alerts.
CREATE OR REPLACE FUNCTION api.keep_euro() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RETURN jsonb_populate_record(NEW, '{"currency": "EUR"}'
    || CASE WHEN TG_NARGS = 0 THEN '{}' ELSE jsonb_build_object(TG_ARGV[0], api.no_leva((to_jsonb(NEW)->>TG_ARGV[0])::numeric, 'BGN', 8)) END);
END $$;
CREATE OR REPLACE TRIGGER keep_euro BEFORE UPDATE ON accounts FOR EACH ROW WHEN (OLD.currency = 'EUR' AND NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_euro();
CREATE OR REPLACE TRIGGER keep_euro BEFORE UPDATE ON recurring_investments FOR EACH ROW WHEN (OLD.currency = 'EUR' AND NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_euro('amount');
CREATE OR REPLACE TRIGGER keep_euro BEFORE UPDATE ON vehicles FOR EACH ROW WHEN (OLD.currency = 'EUR' AND NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_euro('monthly_budget');
CREATE OR REPLACE TRIGGER keep_euro BEFORE UPDATE ON properties FOR EACH ROW WHEN (OLD.currency = 'EUR' AND NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_euro('monthly_budget');
CREATE OR REPLACE TRIGGER keep_euro BEFORE UPDATE ON prices_latest FOR EACH ROW WHEN (OLD.currency = 'EUR' AND NEW.currency = 'BGN') EXECUTE FUNCTION api.keep_euro('price');

-- Bills: the latest charge of a detected subscription, and the price before it changed (two charges in a
-- row at a new amount; one odd charge is never a price change).
ALTER TABLE detected_subscriptions ADD COLUMN IF NOT EXISTS last_amount NUMERIC(20,2) NULL;
ALTER TABLE detected_subscriptions ADD COLUMN IF NOT EXISTS prev_amount NUMERIC(20,2) NULL;
ALTER TABLE detected_subscriptions ADD COLUMN IF NOT EXISTS price_changed_at DATE NULL;
-- The day of the month a reminder was set for (the 31st), kept while shorter months bring its date forward.
-- NULL: the day of due_date.
ALTER TABLE vehicle_reminders ADD COLUMN IF NOT EXISTS due_day SMALLINT NULL;
ALTER TABLE property_reminders ADD COLUMN IF NOT EXISTS due_day SMALLINT NULL;

-- What it is (api.recurring_kind) and the account the latest charge came from. Rows from 0.1.2 have neither:
-- api.refresh_subscriptions checks and fills them in once.
ALTER TABLE detected_subscriptions ADD COLUMN IF NOT EXISTS kind TEXT NULL CHECK (kind IN ('subscription', 'bill'));
ALTER TABLE detected_subscriptions ADD COLUMN IF NOT EXISTS account_id BIGINT NULL REFERENCES accounts(id) ON DELETE SET NULL;


-- ---------------------------------------------------------------------------
-- Per-user keys and row-level security
-- ---------------------------------------------------------------------------

-- A new user's manual connection ("Ръчно въведени") with its two accounts comes from api.seed_user().

-- Keys that were unique for the one owner are unique per user (DBs from before multi-user).
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_external_key;
CREATE UNIQUE INDEX IF NOT EXISTS connections_user_provider_external_key ON connections (user_id, provider, external_id);
ALTER TABLE categories DROP CONSTRAINT IF EXISTS categories_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS categories_user_name_key ON categories (user_id, name);
ALTER TABLE category_rules DROP CONSTRAINT IF EXISTS category_rules_pattern_key;
CREATE UNIQUE INDEX IF NOT EXISTS category_rules_user_pattern_key ON category_rules (user_id, pattern);
ALTER TABLE imported_files DROP CONSTRAINT IF EXISTS imported_files_sha256_key;
CREATE UNIQUE INDEX IF NOT EXISTS imported_files_user_sha256_key ON imported_files (user_id, sha256);
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_dedupe_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_dedupe_key ON notifications (user_id, dedupe_key);
ALTER TABLE detected_subscriptions DROP CONSTRAINT IF EXISTS detected_subscriptions_merchant_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS detected_subscriptions_user_merchant_key ON detected_subscriptions (user_id, merchant_key);
DO $$
DECLARE t text; cols text;
BEGIN
  FOR t, cols IN VALUES ('net_worth_snapshots', 'user_id, as_of'), ('watchlist', 'user_id, asset_id'), ('monthly_reports', 'user_id, period') LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t::regclass AND contype = 'p' AND pg_get_constraintdef(oid) LIKE '%user_id%') THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_pkey');
      EXECUTE format('ALTER TABLE %I ADD PRIMARY KEY (%s)', t, cols);
    END IF;
  END LOOP;
END $$;

-- Row-level security: a user sees and writes only rows with their user_id. FORCE applies it to the table
-- owner too; it never applies to a superuser, so the app runs as the role kontomate_app (kontomate-api.sql).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY api.user_tables() LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN user_id SET DEFAULT api.uid()', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN user_id SET NOT NULL', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant') THEN
      EXECUTE format('CREATE POLICY tenant ON %I USING (user_id = (SELECT api.uid())) WITH CHECK (user_id = (SELECT api.uid()))', t);
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (user_id)', 'idx_' || t || '_user_id', t);
  END LOOP;
END $$;

-- Assets: everyone sees the shared market assets, and only their own private ones.
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE assets FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'assets' AND policyname = 'shared_or_own') THEN
    CREATE POLICY shared_or_own ON assets
      USING (owner_user_id IS NULL OR owner_user_id = (SELECT api.uid()))
      WITH CHECK (owner_user_id IS NULL OR owner_user_id = (SELECT api.uid()));
  END IF;
END $$;

-- The free local app (13.12.2026) has no login, 2FA, plans, admin or feedback inbox: their tables go.
DROP TABLE IF EXISTS activity_logs, workflow_executions, auth_tokens, auth_mail_log, auth_ip_log, login_attempts, revoked_sessions, user_totp, known_devices, feedback;
ALTER TABLE users DROP COLUMN IF EXISTS sessions_valid_from, DROP COLUMN IF EXISTS pro_until, DROP COLUMN IF EXISTS trial_ends_at;
DROP FUNCTION IF EXISTS api.activity_log_cap() CASCADE;
DROP FUNCTION IF EXISTS api.server_audit_action(text);
-- E-mail notifications went with the hosted app (15.12.2026): forget their saved settings.
DELETE FROM user_settings WHERE key IN ('notify_email', 'notify_channels', 'email_kinds');
