# Contributing to KontoMate

Thanks for helping. Bug reports, translations, documentation and code are all welcome.

## Reporting a bug or an idea

Open an [issue](https://github.com/hadesflow-ai/kontomate/issues). Say which version you run (*Settings → Updates* or the bottom of the menu) and your system. **Never paste real statements, account numbers, keys or screenshots that show your money.** Describe the problem, or reproduce it in the [online demo](https://demo.kontomate.com), which has sample data.

## Setting up

```bash
npm install
npm run dev:mock     # app with demo data at http://localhost:8080 (the terminal prints the link to open)
```

Node.js 22.12 or newer. No other services: the database is PGlite (Postgres in WebAssembly) and runs inside the app.

## Before a pull request

```bash
npm run typecheck    # app, server and Electron
npm run lint
npm run test:sql     # db/*.sql in PGlite: schema, API cases
npm run test:server  # server routes: AI, connections, data folder, MCP
npm run test:ui      # pages, components and src/lib, without a browser
npm run test:app     # clicks through the running app in Chrome or Edge (-- --shots: a picture of every page)
npm run test:i18n    # every locale against en.ts
```

CI runs the same checks on every pull request.

## Ground rules

- **Read-only, forever.** KontoMate never trades, pays, transfers or moves money. Pull requests that add any of that are declined. Platform and bank integrations must use read-only access and refuse keys that can trade or withdraw.
- **Facts, not advice.** The assistant and the reports state facts and trends. They never tell anyone to buy or sell something.
- **Nothing leaves the computer** except what the user turned on (prices, their AI provider, their bank or platform, the update check). No analytics, no telemetry, no new hosts in the CSP without a good reason.
- **Business logic goes in SQL.** A new feature is usually a new `api.f_<domain>__<name>` function in `db/kontomate-api.sql` (with an `api.fail('<code>')` for each invalid input), a page in `src/pages/`, and a case in `scripts/test-sql.mjs`. See [db/README.md](db/README.md).
- **Every user-visible text in 8 languages.** Add the key to `src/i18n/locales/en.ts` and the 7 other locales. If you can't translate, copy the English text and say so in the pull request; `npm run test:i18n` lists untranslated texts. After changing `db/messages.json`, `db/help-articles.json` or error and seed texts, run `npm run i18n:sql`.
- **Money is formatted with the helpers** (`formatEur`, `formatMoney`, `<Money>`), never by hand, so *Hide amounts* keeps working.
- **Design:** use the theme tokens (`bg-card`, `text-muted-foreground`…), never raw colours; check light and dark at 375, 768 and 1280 px.

[CLAUDE.md](CLAUDE.md) describes the architecture in more detail (it is written for AI coding assistants, but it is the best map of the code).

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
