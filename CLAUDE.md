# CLAUDE.md — KontoMate

Context for AI coding assistants (and humans) working on this codebase. `AGENTS.md` points here.

## What it is

KontoMate is a **free, open-source (MIT) desktop app** for Windows, macOS and Linux that tracks one person's money: bank accounts and cards, investments, crypto, gold, cash, cars and homes. It runs entirely on the user's computer: no account, no server, no telemetry. The UI is in 8 languages; totals are in EUR. There is no leva: what still comes in it (a statement or a bank's payment from before 2026) is stored in euros at the fixed 1.95583.

- **Banks:** statement import (PDF, CSV, Excel, XML, photo), or a read-only connection through the user's **own** Enable Banking application (EU PSD2).
- **Platforms:** Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro with the user's **own read-only key** (keys that can trade or withdraw are refused where the platform reports a key's rights: Binance, Kraken, Coinbase, Bybit; Trading 212 and eToro can't be checked, and the UI says so), or an import of positions.
- **Money tools:** dashboard, budget with a spending calendar, income/expense plan, recurring investments, Property and Car (one page component, `src/components/finance/CostTracker.tsx`), goals, watchlist and alerts, detected subscriptions, monthly reports, insights.
- **AI (optional, user's own key):** statement extraction, categorisation, an assistant, the monthly report. OpenRouter by default (`anthropic/claude-haiku-5.5`), or any OpenAI-compatible URL (Ollama, LM Studio).
- **MCP server** so Claude Desktop, Claude Code, Codex and Cursor can read the user's data.
- **Online demo** (demo.kontomate.com): the same app and server routes in the browser, nothing saved.

## Architecture

```
electron/main.ts ─ starts server/app.ts ─ PGlite on disk (<userData>/data), runs db/*.sql when they changed
                                        ├─ server/http.ts: 127.0.0.1 only, serves dist/ + /api/*
                                        ├─ server/routes.ts: the /api/* handlers (shared with the online demo)
                                        ├─ server/jobs.ts: prices 15 min, hourly alerts, sync 6 h, daily, monthly
                                        ├─ server/ai/*: AI client and prompts (user's key)
                                        ├─ server/connections/*: Enable Banking + platform readers (user's keys)
                                        └─ server/mcp/*: MCP bridge (stdio) → the running app's API
BrowserWindow → http://127.0.0.1:<port>/__open?t=<token>  (src/: React SPA)
```

- **One user** (id 1, role `owner`). The SQL keeps its row-level security from the hosted past: every call sets `app.user_id`, and the server connects as the restricted role `kontomate_app` (`server/db.ts`, `openDb`). The API refuses a superuser.
- **Local server security** (`server/http.ts`): loopback only; `/api/*` needs this start's token (cookie `kontomate_local`, HttpOnly, SameSite=Strict, set once through `/__open?t=`); the Host header must match (DNS rebinding) and a write's Origin too.
- **Routes** are `"POST /api/<name>": (body) => Promise<[status, body]>` in `createRoutes({ db, files, lock, ai, connections, mcp, update, desktop, ... })`. A missing dependency means the route answers `not_available` or a harmless status, which is how the online demo and `npm run serve` drop desktop-only parts.
- **Data folder** (`server/datadir.ts`): `<userData>` on Windows `%APPDATA%\KontoMate`, macOS `~/Library/Application Support/KontoMate`, Linux `~/.config/KontoMate`; `KONTOMATE_DIR` or `--data=` override it. *Move* writes a pointer `location.json`; `resolveAppDir()` follows it (the MCP bridge too). `running.lock` keeps a second process out of a folder in use (`server/in-use.ts`). The port stays the same per folder (file `port`), because the page keeps Hide amounts, the theme and hints per address. A new file in the folder goes into `APP_FILES`.
- **Backups** (`server/backup.ts`): PGlite data-dir dumps (gzipped tar) daily (7 daily + 4 weekly kept) and before a version upgrade. *Restore* (`server/restore.ts`) checks the copy, writes `restore.json` and restarts; before anything opens the data, `applyPendingRestore` unpacks the copy into `data.restoring` and opens it there once (PGlite silently starts empty from a bad one), then the current data moves to `backups/before-restore-*`. When the data doesn't open, `electron/recover.ts` offers the backups in native dialogs.
- **Keys** (`server/connections/keys.ts`, `server/ai/config.ts`): encrypted with Electron's asynchronous `safeStorage` (`electron/key-codec.ts`, the OS key store); each key is marked encrypted or plain, and plain ones are encrypted at the next start that can. Never in backups or exports.
- **App lock** (`server/lock.ts`): optional password (scrypt, at least 8 characters), locks the API after idle minutes; wrong tries count on over a restart. While the app is locked or amounts are hidden, desktop notifications only say that there is something new (`electron/notes.ts`).
- **Updates** (`electron/updater.ts`): electron-updater against GitHub Releases of `hadesflow-ai/kontomate`; Windows and AppImage install themselves, macOS and .deb get a download link. Switch in `<appDir>/update.json`, on by default. The only call home.
- **Packaging:** `npm run package` → `scripts/package-desktop.mjs` stages `release/app` and runs electron-builder (`electron-builder.config.cjs`); unsigned. Tag `v<version>` → `.github/workflows/release.yml` builds all three systems into a draft release with SHA-256 sums.

## Business logic in Postgres

- **`api.finance(method, params, user_id)`** (`db/kontomate-api.sql`) dispatches `"<domain>.<name>"` to `api.f_<domain>__<name>(jsonb)`. The browser reaches it as `POST /api/finance { method, params }`. **A new feature is usually one new `api.f_*` function plus a page**, no new route.
- **`api.internal(method, params)`** → `api.i_*`: only the server calls it (sync storage, bank sessions, delete-all). Never expose an `i_*` through `api.finance`.
- **`api.job_*()`**: called by `server/jobs.ts`. Per-user handlers catch `query_canceled` as well as `OTHERS`.
- **Every per-user table** has `user_id DEFAULT api.uid()` and FORCE row-level security, and is listed in `api.user_tables()` (`kontomate-schema.sql`); `test:sql` fails otherwise. Views are `security_invoker`.
- **The SQL files are idempotent** and run when they differ from what the database had last, also after someone went back to an older version and updated again (`openDb`, `api.after_older_version`): never add a destructive change without a guard.
- **Errors:** `api.fail('<code>')` or `api.fail('<code>:' || param)` (P0001) → 400 `{ error: "<code>[:param]" }` → the app shows `t("error.<code>", { param })`. A data or constraint error becomes `invalid_input`.
- **Shared vs private assets** (`api.resolve_asset`): only what a platform reports (`trusted`) or a known coin becomes a shared market asset; everything a user adds is private. Shared prices come only from the price job. `api.job_price_targets` / `job_store_prices` are the only `SECURITY DEFINER` functions (search_path `pg_catalog, pg_temp`, every table written `public.<table>`). Don't add more.
- **Ids a caller passes** go through `api.check_asset` / `check_category` / `check_account`.
- **Imports:** `imports.overview`, `imports.files`, `imports.undo` (removes exactly what a file added; every transaction and lot has `import_id`), overlapping statements add only new rows, `transactions.import { account_id | new_account, closing_balance? }`, `transactions.import_check`. One file is about a month: at most 10 PDF pages or 300 CSV rows (`src/lib/import-size.ts`, `server/ai/import-size.ts`). Excel/XML become CSV in the browser (`src/lib/spreadsheet.ts`).
- **Income and spending:** every total uses `flow` / `flow_eur` of `api.v_transactions` (the category's kind, else the sign, so a refund lowers spending). It is NULL while a bank hasn't said whether a payment is money in or out (`direction_unknown`): such a row is in no total until the user answers.
- **Balances** count from the newest known one, typed in or a statement's (`api.anchor`), and follow the payments after it (`api.roll_balance`).
- **The same payment** from two sources is one row: a statement is matched by `api.match_rows`, a bank sync by `api.store_bank_rows`, two accounts by `accounts.merge`. What the user changed is in `edited`, the bank's original in `bank_values`.
- **Transfers** between own accounts (`api.transfer_candidates()`, needs evidence via `api.transfer_evidence()`), **statement coverage** (`imports.coverage`), **bills** (`subscriptions.list`), **insights** (`api.insights_now`, off by default), **credit cards** (negative balance, `accounts.set_balance` anchors), **cash flow** (`dashboard.cashflow` → `CashflowSankey.tsx`).
- **Purchases (lots):** `purchases`, one row per bought lot; `api.record_purchase()` updates the manual holding (weighted average) and ticks off the recurring investment's month.
- **IBANs:** only country + last 4 are stored (`api.short_iban`, "BG…5501").
- **Prices:** Frankfurter (FX) and CoinGecko (crypto; gold/silver via PAX Gold and Kinesis Silver, 1 coin = 1 troy oz). Stocks and ETFs are valued at the price of the last positions import or sync.
- **Demo data:** `demo.load` (only into an empty account) / `demo.clear` (removes exactly the recorded ids).

## AI

- `server/ai/client.ts`: OpenAI-compatible chat calls with JSON-schema output and one repair attempt; provider errors become codes. Without a key: `ai_not_configured`, and the UI shows "Add an AI key" (`AiNeededNotice`).
- `server/ai/assistant.ts`: a scope check first (in scope / advice / off topic / prompt; fail-closed), then the agent with a **fixed tool list, each tool one `api.finance` method**. Never give it free SQL. Write tools only **propose** (`assistant.propose`); the user confirms under the chat.
- `server/ai/import.ts`, `categorize.ts`, `report.ts`, prompts in `prompts.ts`. Daily soft limits protect the user's credit; the user can raise them (`src/lib/ai-limit.ts`).
- **Facts, never advice:** the assistant and reports never tell the user to buy or sell.

## MCP

`server/mcp/`: `KontoMate.exe <unpacked>/mcp.mjs --data <dir> --desktop` (run with `ELECTRON_RUN_AS_NODE=1`), or `node dist-electron/mcp.mjs --data <dir>` from source. It talks to the running app's API (starting it if needed). Read tools by default; write tools only while *Allow changes* (`mcp_writes` setting) is on; nothing deletes or moves money. Settings → *Connect to AI apps* (`src/components/McpSettings.tsx`) prints the config per client.

## Frontend

React 18 + TypeScript · Vite 8 (Rolldown, SWC) · Tailwind 3 + shadcn/ui · React Router 7 (lazy pages, imports from `react-router`) · TanStack Query 5 · React Hook Form · Lucide · PGlite (online demo only).

- Call the API with `useFinance` / `useFinanceMutation` (`src/lib/api.ts`); route paths are in `src/lib/config.ts`. A failed refresh keeps the data on screen; a failed save is always reported once (`src/lib/query-client.ts`; a form that shows the error itself passes `onError: shownInForm`).
- **Menu** (`src/lib/nav.ts`): pages that belong together share one entry and tabs. `AppShell` has the one `<main>`; a page draws none.
- **Numbers from Postgres may arrive as strings:** coerce with `Number()`.
- **Money:** always `formatEur` / `formatMoney` / `<Money>` (two decimals, grouped, in the UI language's style); quantities `formatQuantity`. **Hide amounts** (`src/lib/privacy.tsx`) makes those helpers return `****`; never format a personal amount by hand. `maskAmounts()` for stored text (notifications, reports, chat).
- **Typed numbers:** `NumberInput` with `parseNum` / `numText` (`src/lib/validate.ts`) reads both "1.234,50" and "1,234.50"; never `Number()` on what was typed, never `String()` to fill a field.
- **Finance UI kit:** `src/components/finance/ui.tsx` (Page, Panel, Money, Stat, QueryState, EmptyState, ConfirmAction…) and `charts.tsx` (built on recharts).
- **Online demo** (`src/demo/`, only when `__DEMO__`): `createRoutes({ db })` on in-memory PGlite plus demo-only answers (canned assistant and import; connecting, backups, MCP say "download the app"). Vite aliases `node:*` to `src/demo/node-stub.ts`, so server code the routes import must not use Node APIs at module top level. Settings hides the desktop-only panels in the demo.
- **Onboarding** (`src/components/onboarding/`), **Is my data safe?** (`src/components/DataSafety.tsx`: every sentence must stay true of the code), **What's new** (`src/content/releases.ts`, 8 languages).

## Languages

- `src/i18n/`, no library. `locales/en.ts` is the source and types `t()`; every other locale is `Record<MessageKey, string>`. **Never hard-code user-visible text.** Add a key to all 8 locales, then `npm run test:i18n`.
- `t("key", { param })`, `tNode()` for React placeholders, `tMaybe()` for runtime keys. Plurals in ICU style.
- Server-side text (notifications, reports) follows the `language` setting: templates in `db/messages.json`, `api.tpl(key, params)`. Help articles: `db/help-articles.json`. After changing either, or `seed.*` / `error.*` keys, run `npm run i18n:sql` (regenerates `api.messages()` and `api.help_articles()`).
- Server errors are codes (`error.<code>` keys), never sentences.
- Seeded names (categories, manual accounts) are stored in Bulgarian and shown through `displayName()` (`src/lib/seed-names.ts`).

## Design system

"Quiet confidence": paper, ink and graphite with one yellow (`--primary` `#fcd535`, dark text) for primary buttons and the net-worth line only. Light (`:root`) and dark (`.dark`) in `src/index.css`; theme in `src/lib/theme.tsx`, applied before paint by `public/theme-init.js` (the CSP forbids inline scripts). Cards 16 px radius with `.card-soft`; one `.card-hero` per page. Gains/losses with `--success` / `--destructive` (AA in both themes). IBM Plex Sans/Mono, self-hosted. Lucide icons at 2 px. Charts use `--chart-1..8`, `--chart-other` for "Other" and `--primary-text`, never hex; an asset class has the same colour everywhere (`src/lib/chart-data.ts`). Tables become card lists below `lg`; small links get `.tap-target`. Use tokens, never raw colours; check both themes at 375, 768 and 1280 px.

## Rules

- **Read-only, forever:** never build trading, payment or transfer features, and never request write scopes from a bank or platform.
- **Nothing leaves the computer** unless the user turned it on. No analytics; don't add hosts to the CSP (`index.html`, Electron) without a reason.
- **Not investment advice.**
- **Never commit secrets or real financial data** (statements, account numbers, keys), also not in tests or screenshots.
- Run `npm run typecheck`, `npm run lint`, `npm run test:sql` (after SQL changes), `npm run test:server` (after server changes), `npm run test:ui` (after page changes), `npm run test:app` (the running app in a browser, before a pull request) and `npm run test:i18n` (after text changes). `npm run build` does not typecheck.

## Commands

```bash
npm run dev          # local server + Vite with hot reload (data in ./.kontomate-dev)
npm run dev:mock     # the same with a fresh folder full of demo data (-- --empty: a new account)
npm start            # build and open the desktop app
npm run serve        # the app without a window (data in ~/.kontomate, port 8765)
npm run build:demo   # online demo → dist-demo/   (npm run preview:demo: http://localhost:4174)
npm run package      # installers for this system → release/out (-- --dir: only the unpacked app)
node scripts/start-packaged.mjs   # starts the packaged app once on throwaway data and checks that it answers
npm run typecheck    # app, server, Electron
npm run lint
npm run test:sql     # db/*.sql in PGlite: scripts/test-sql.mjs + scripts/sql-tests/ (-- totals: only those files)
npm run test:server  # server routes, AI, connections, data folder, MCP
npm run test:ui      # pages, components and src/lib, without a browser
npm run test:app     # clicks through the running app in Chrome or Edge, on throwaway data
npm run test:i18n    # locales against en.ts
npm run i18n:sql     # regenerate api.messages() / api.help_articles()
node scripts/generate-icons.mjs   # icons from the logo
```
