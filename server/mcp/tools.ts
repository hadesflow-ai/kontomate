/**
 * What AI apps connected over MCP (Claude Desktop, Claude Code, Codex, Cursor…) may do: each tool is fixed to one
 * api.finance method, like the in-app assistant's tools. They read by default; the few that add or change data are
 * offered only while Settings → Connect to AI apps → "Allow changes" (setting mcp_writes) is on, and the app checks
 * that again on every call. Nothing here can move money, delete data or reach keys, files or settings.
 */
type Args = Record<string, unknown>;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** Adds or changes data: only with mcp_writes on. */
  write?: boolean;
  run: (a: Args) => [method: string, params: Args];
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object" as const, properties, required });
const none = obj({});
const clean = (a: Args) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== "" && v !== null && v !== undefined));
const MONTH = { type: "string", description: "Month as YYYY-MM; leave out for the current month" };

const NOTE = "Amounts are in EUR unless a currency is given. KontoMate states facts; it gives no investment advice.";

export const MCP_TOOLS: McpTool[] = [
  {
    name: "get_overview", title: "Financial overview", inputSchema: none,
    description: `Net worth now (cash, investments, by asset class, platform and currency), the 30-day change, net-worth history for the last 90 days, this month's income, expenses and budget, upcoming recurring investments and goals. Start here for general questions. ${NOTE}`,
    run: () => ["dashboard.overview", { days: 90 }],
  },
  {
    name: "list_accounts", title: "Accounts", inputSchema: none,
    description: "Every account (bank accounts, cards, cash, investment platforms) with its balance, currency and where its data comes from.",
    run: () => ["accounts.list", {}],
  },
  {
    name: "search_transactions", title: "Search transactions",
    description: "Bank, card and cash transactions. Amounts < 0 are expenses. Returns items, total, in_eur and out_eur.",
    inputSchema: obj({
      from: { type: "string", description: "First date, YYYY-MM-DD (default: 29 days ago, which is 30 days with today)" },
      to: { type: "string", description: "Last date, YYYY-MM-DD (default: today)" },
      q: { type: "string", description: "Text in the description or counterparty" },
      category_id: { type: ["number", "string"], description: "A category id from list_categories, or \"none\" for uncategorised" },
      direction: { type: "string", enum: ["in", "out"], description: "in = income, out = expenses" },
      limit: { type: "number", description: "At most 100" },
    }),
    run: (a) => ["transactions.list", clean({ from: str(a.from), to: str(a.to), q: str(a.q), category_id: a.category_id, direction: str(a.direction), limit: num(a.limit) })],
  },
  {
    name: "get_cash_flow", title: "Cash flow",
    description: "Money in and out by category over the last 30, 90 or 365 days (transfers between own accounts left out).",
    inputSchema: obj({ days: { type: "number", enum: [30, 90, 365] } }),
    run: (a) => ["dashboard.cashflow", { days: [30, 90, 365].includes(Number(a.days)) ? Number(a.days) : 30 }],
  },
  {
    name: "get_budget", title: "Monthly budget", inputSchema: obj({ month: MONTH }),
    description: "One month's budget: income, expenses, spending per category against its limit, uncategorised spending, spending per day and over the last 6 months.",
    run: (a) => ["budget.month", str(a.month) ? { month: str(a.month) } : {}],
  },
  {
    name: "get_income_expense_plan", title: "Income and expense plan", inputSchema: none,
    description: "The owner's own plan: income sources and fixed expenses with their frequency and monthly equivalent, and what is left each month.",
    run: () => ["plan.summary", {}],
  },
  {
    name: "get_portfolio", title: "Portfolio", inputSchema: none,
    description: `All investment positions (crypto, stocks, ETFs, gold, silver) across platforms: quantity, price, value in EUR, amount invested, profit/loss, 24h change, totals and allocation. Gold and silver are in grams. ${NOTE}`,
    run: () => ["portfolio.holdings", {}],
  },
  {
    name: "get_investment_income", title: "Dividends and interest", inputSchema: none,
    description: "Dividends, interest and staking received over the last 12 months: total, per month, per asset.",
    run: () => ["portfolio.income", {}],
  },
  {
    name: "get_recurring_investments", title: "Recurring investments", inputSchema: none,
    description: "Recurring monthly investments: id, name, platform, amount or quantity, day of the month, whether it was made this month, history and total invested.",
    run: () => ["recurring.list", {}],
  },
  {
    name: "get_goals", title: "Goals", inputSchema: none,
    description: "Financial goals: target, deadline, current value, progress, projected date at the current pace and the monthly amount needed.",
    run: () => ["goals.list", {}],
  },
  {
    name: "get_subscriptions", title: "Subscriptions and bills", inputSchema: none,
    description: "Recurring payments found in the transactions (subscriptions, rent, bills): amount, next expected payment, missed or upcoming, total per month.",
    run: () => ["subscriptions.list", {}],
  },
  {
    name: "list_categories", title: "Categories", inputSchema: none,
    description: "Expense and income categories with id, type, monthly limit and this month's spending. Some names are stored in Bulgarian.",
    run: () => ["categories.list", {}],
  },
  {
    name: "get_prices", title: "Prices", inputSchema: obj({ query: { type: "string", description: "Symbol or part of the name, e.g. BTC, VWCE, gold" } }, ["query"]),
    description: "Latest prices of assets by symbol or name, with the 24h change and the asset id that create_price_alert needs.",
    run: (a) => ["assets.search", { q: str(a.query) }],
  },
  {
    name: "get_watchlist", title: "Watchlist", inputSchema: none,
    description: "The assets on the owner's watchlist with their prices.",
    run: () => ["markets.watchlist", {}],
  },
  {
    name: "list_alerts", title: "Alerts", inputSchema: none,
    description: "The owner's price and budget alerts.",
    run: () => ["alerts.list", {}],
  },
  {
    name: "list_monthly_reports", title: "Monthly reports", inputSchema: none,
    description: "The monthly reports KontoMate has written (their periods).",
    run: () => ["reports.list", {}],
  },
  {
    name: "get_monthly_report", title: "Monthly report", inputSchema: obj({ period: { type: "string", description: "Month as YYYY-MM" } }, ["period"]),
    description: "One monthly report: what happened with income, spending, investments and net worth that month.",
    run: (a) => ["reports.get", { period: str(a.period) }],
  },

  // --- Changes: offered only with "Allow changes" on ---
  {
    name: "add_cash_transaction", title: "Add a cash transaction", write: true,
    description: "Records a transaction in the cash account (a cash payment, a receipt, something the bank doesn't show). amount < 0 for an expense, > 0 for income. Only when the owner asks for it.",
    inputSchema: obj({
      amount: { type: "number", description: "Amount in EUR; negative for an expense" },
      description: { type: "string", description: "Short description, e.g. the shop" },
      category_id: { type: "number", description: "Category id from list_categories" },
      date: { type: "string", description: "YYYY-MM-DD; leave out for today" },
    }, ["amount", "description"]),
    run: (a) => ["transactions.add", { amount: num(a.amount), description: str(a.description), category_id: num(a.category_id) ?? null, booked_at: str(a.date) || null }],
  },
  {
    name: "set_transaction_category", title: "Categorise a transaction", write: true,
    description: "Puts one transaction (id from search_transactions) in a category (id from list_categories).",
    inputSchema: obj({ transaction_id: { type: "number" }, category_id: { type: "number" } }, ["transaction_id", "category_id"]),
    run: (a) => ["transactions.set_category", { id: num(a.transaction_id), category_id: num(a.category_id) }],
  },
  {
    name: "mark_investment_done", title: "Mark a recurring investment done", write: true,
    description: "Marks a recurring investment (id from get_recurring_investments) as made this month, optionally with the amount actually paid.",
    inputSchema: obj({ investment_id: { type: "number" }, amount_paid: { type: "number", description: "Amount paid in EUR, if known" } }, ["investment_id"]),
    run: (a) => ["recurring.mark_done", { id: num(a.investment_id), amount: num(a.amount_paid) ?? null }],
  },
  {
    name: "create_price_alert", title: "Create a price alert", write: true,
    description: "A price alert: kind price_above, price_below or price_change_pct (24h move in %). threshold is in the price currency from get_prices (gold and silver: EUR per gram).",
    inputSchema: obj({
      kind: { type: "string", enum: ["price_above", "price_below", "price_change_pct"] },
      asset_id: { type: "number", description: "Asset id from get_prices" },
      threshold: { type: "number" },
    }, ["kind", "asset_id", "threshold"]),
    run: (a) => ["alerts.upsert", { kind: str(a.kind), asset_id: num(a.asset_id), threshold: num(a.threshold) }],
  },
];
