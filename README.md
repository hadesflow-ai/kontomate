<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark.png">
  <img src="docs/readme/hero-light.png" alt="KontoMate: your money in one place, on your own computer. Free, open source, for Windows, macOS and Linux." width="100%">
</picture>
</p>

<p align="center">
  <a href="https://github.com/hadesflow-ai/kontomate/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/hadesflow-ai/kontomate?label=download&color=fcd535&labelColor=15171c"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-fcd535?labelColor=15171c"></a>
  <a href="https://github.com/hadesflow-ai/kontomate/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/hadesflow-ai/kontomate/ci.yml?branch=main&label=ci&labelColor=15171c"></a>
  <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/Windows%20·%20macOS%20·%20Linux-15171c">
</p>

<p align="center">
  <a href="https://kontomate.com/download/"><b>Download</b></a> ·
  <a href="https://demo.kontomate.com">Try the online demo</a> ·
  <a href="https://kontomate.com">Website</a> ·
  <a href="https://github.com/hadesflow-ai/kontomate/issues">Report a bug</a>
</p>

# KontoMate

**Your money in one place, on your own computer.** KontoMate is a free, open-source desktop app for Windows, macOS and Linux that keeps track of your bank accounts, cards, investments, crypto, gold and cash. There is no account to create and no server: your data stays in a folder on your computer.

<p align="center">
  <a href="docs/readme/kontomate-launch.mp4"><img src="docs/readme/launch-preview.gif" alt="The 48-second launch video (click to play)" width="100%"></a>
  <br><sub>48 seconds, click to play</sub>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/features-dark.png">
  <img src="docs/readme/features-light.png" alt="Everything in one view; banks and brokers; or just import; read-only, forever; ask your AI apps; free and open source." width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/screenshot-dark.png">
  <img src="docs/readme/screenshot-light.png" alt="The KontoMate dashboard with demo data: net worth, its chart over time, the split by asset type and cash flow." width="100%">
</picture>

- **Everything in one view:** net worth, cash flow, budget, income and expense plan, portfolio, goals, subscriptions, monthly reports.
- **Banks:** import statements (PDF, CSV, Excel, XML or a photo), or connect your bank read-only through your own free [Enable Banking](https://enablebanking.com) application (EU, PSD2).
- **Exchanges and brokers:** connect Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit or eToro with a **read-only** key, or import a statement or a screenshot of your positions.
- **Gold, cash, cars, homes:** add them by hand; track running costs and rent month by month.
- **Prices** for crypto, gold, silver and currencies update every 15 minutes (CoinGecko, ECB rates via Frankfurter).
- **Optional AI** with your own key: read statements and photos, categorise transactions, an assistant you can ask about your money, a monthly report. Use OpenRouter, or a model on your own computer (Ollama, LM Studio).
- **Ask Claude, Codex or Cursor** about your money through the built-in MCP server.
- **8 languages:** English, Bulgarian, German, Spanish, French, Italian, Polish, Romanian. Amounts in EUR.

KontoMate only reads. It never trades, pays or moves money, and it never will. It states facts about your money; it is **not investment advice**.

## Download

Get the installer for your system from [kontomate.com/download](https://kontomate.com/download/) or [GitHub Releases](https://github.com/hadesflow-ai/kontomate/releases/latest):

| System | File |
|---|---|
| Windows 10/11 (64-bit) | `KontoMate-Setup-<version>.exe` |
| macOS 12+ (Apple Silicon) | `KontoMate-<version>-mac-arm64.dmg` |
| macOS 12+ (Intel) | `KontoMate-<version>-mac-x64.dmg` |
| Linux (x64) | `.AppImage` or `.deb` |

Each release lists SHA-256 checksums (`SHA256SUMS-<os>.txt`).

**The installers are not code-signed yet.**
- **Windows** shows a SmartScreen warning. Choose *More info* → *Run anyway*.
- **macOS:** open the app once with right-click → *Open*. If macOS still refuses, go to *System Settings* → *Privacy & Security* → *Open Anyway*.

**Requirements:** 4 GB RAM (8 GB recommended), about 400 MB of disk space plus your data (usually under 500 MB with backups). Internet is needed only for prices, AI, bank and platform sync, and the update check.

## Your data

| System | Data folder |
|---|---|
| Windows | `%APPDATA%\KontoMate` |
| macOS | `~/Library/Application Support/KontoMate` |
| Linux | `~/.config/KontoMate` |

- **Backups:** KontoMate makes a backup every day and before every upgrade, keeping 7 daily and 4 weekly copies in `backups/`. *Settings → Backups* can back up now, restore a backup or a file, open the folder, or move it (for example to an encrypted drive).
- **Keys** (bank, platform, AI) are encrypted with your system's key store (Windows DPAPI, macOS Keychain, Linux Secret Service). Where there is none (some Linux systems, `npm run serve`), they stay unencrypted in the data folder and KontoMate says so. They are never in backups or exports.
- **App lock:** an optional password that locks KontoMate after the idle time you choose. It doesn't encrypt the files: use your system's disk encryption for that.
- **Uninstalling** keeps the data folder. Delete it yourself if you want it gone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/privacy-dark.png">
  <img src="docs/readme/privacy-light.png" alt="Everything stays on your computer: the app, your data and your keys. The only things that leave it are price requests, your AI provider when you use AI, your bank or broker connections, and the update check." width="100%">
</picture>

**What leaves your computer:** price requests (only coin and currency names), what an AI feature needs when you use it (*Settings → AI → What is sent* lists it), your bank and platform requests, and an update check against GitHub Releases at the start and every 6 hours, with an automatic download on Windows and AppImage (you can switch it off). That's all: no analytics, no telemetry.

## Connect AI apps (MCP)

*Settings → Connect to AI apps* shows the exact snippet for Claude Desktop, Claude Code, Codex and Cursor. The AI app can then read your accounts, transactions, budget, portfolio and reports, and starts KontoMate if it isn't running. Changes (a cash transaction, a category, a price alert, marking a recurring investment as done) work only while you switch on *Allow changes*. Nothing can delete data or move money. What you ask, and the accounts and transactions the AI app reads to answer, go to its provider, under its terms.

## Run from source

Needs Node.js 22.12 or newer.

```bash
npm install
npm start          # build and open the desktop app
npm run serve      # the same app without a window: open the printed link in a browser (data in ~/.kontomate, port 8765)
npm run dev        # development: Vite with hot reload + the local server (data in ./.kontomate-dev)
npm run dev:mock   # the same with a throw-away folder full of demo data (add -- --empty for a new account)
npm run build:demo # the in-browser demo (demo.kontomate.com) in dist-demo/
npm run package    # installers for this system in release/out
```

`npm run serve` is also how to run KontoMate on a home server: reach it through an SSH tunnel (`ssh -L 8765:127.0.0.1:8765 you@server`). It only listens on 127.0.0.1.

`KONTOMATE_DIR` (or `--data=<folder>` for the desktop app) keeps the data somewhere else, for example a second profile.

## How it works

```
Electron ─ local server on 127.0.0.1 (server/) ─ PGlite: Postgres in WebAssembly, on disk
   │            │                                     └─ db/*.sql: all business logic (api.finance)
   │            ├─ scheduler: prices, sync, alerts, monthly report
   │            ├─ AI client (your key), bank and platform readers (your keys)
   │            └─ MCP bridge for AI apps
   └─ window → the React app (src/), the same one as the online demo
```

- **React 18, TypeScript, Vite, Tailwind, shadcn/ui** for the app; **Electron** for the window, desktop notifications and updates.
- **Business logic lives in SQL** (`db/kontomate-api.sql`): the app calls `api.finance(method, params)`, so most features are one SQL function plus a page. PGlite runs the same SQL in the desktop app, in the tests and in the online demo.
- The online demo runs the app's own server routes and SQL in the browser; it saves nothing.

## Contributing

Bug reports, translations and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Made by [HadesFlow](https://hadesflow.com).
