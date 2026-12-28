/**
 * Public demo (npm run build:demo → demo.kontomate.com): the desktop app's own server routes (server/routes.ts) and
 * the REAL db/*.sql, running in the browser with PGlite (Postgres compiled to WebAssembly). So the demo can't drift
 * from the app.
 *
 * - Only bundled when __DEMO__ is true (vite --mode demo); the normal build never contains this file. Node-only
 *   modules the routes import (fs, path, crypto, zlib) are replaced by stubs (node-stub.ts): the parts that use them
 *   (backups, app lock, keys) are simply not given to the routes here.
 * - Starts already filled by demo.load; clearing the demo data shows the welcome guide.
 * - No network calls: no AI, no banks, no platforms. The assistant and import give canned answers; connecting a
 *   bank, a platform or an AI key, backups and AI apps say "download the app". Data is gone on reload.
 */
import baseSchema from "../../db/base-schema.sql?raw";
import schema from "../../db/kontomate-schema.sql?raw";
import apiSql from "../../db/kontomate-api.sql?raw";
import { getLanguage, t } from "@/i18n";
import { formatEur, todayIso } from "@/lib/format";
import { openDb, type Db } from "../../server/db";
import { createRoutes, type Handler } from "../../server/routes";

type Body = Record<string, unknown>;
type Result = [status: number, data: unknown];

/** n days before today, counted from the visitor's own day like the database does (server/time.ts). */
const day = (n: number) => new Date(Date.parse(`${todayIso()}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
const str = (v: unknown) => String(v ?? "");
/** Turned into "Not in the online demo: download KontoMate…" by translateApiError. */
const download = (): Result => [400, { error: "demo_download" }];

async function start(): Promise<Db> {
  // The same start as the desktop app (server/db.ts): schema, the one user, the restricted role.
  const db = await openDb({ schema: [baseSchema, schema, apiSql] });
  await db.finance("settings.set", { key: "language", value: getLanguage() });
  // Market prices first, as the price job would have written them (as the table owner): today's price and 90 days
  // of history for the shared coins and gold. Done before demo.load, so its net-worth history ends at today's
  // value instead of jumping on the last day.
  for (const symbol of ["BTC", "ETH"]) {
    await db.one("SELECT api.resolve_asset($1::jsonb, false)", [JSON.stringify({ asset: { symbol, asset_class: "crypto" } })]);
  }
  await db.pg.exec("RESET ROLE");
  await db.pg.exec(`
    WITH p(symbol, price, chg) AS (VALUES ('BTC', 86450.0, 1.8), ('ETH', 3065.0, -0.9), ('XAU', 118.4, 0.3))
    , a AS (SELECT a.id, p.* FROM assets a JOIN p ON p.symbol = a.symbol WHERE a.owner_user_id IS NULL)
    , h AS (INSERT INTO price_history (asset_id, day, close, currency)
        SELECT id, current_date - g, round((price * (1 - g * 0.0012 + 0.05 * sin(g / 7.0)))::numeric, 2), 'EUR'
        FROM a, generate_series(0, 89) g ON CONFLICT DO NOTHING)
    INSERT INTO prices_latest (asset_id, price, currency, change_24h_pct, source)
    SELECT id, price, 'EUR', chg, 'demo' FROM a
    ON CONFLICT (asset_id) DO UPDATE SET price = EXCLUDED.price, change_24h_pct = EXCLUDED.change_24h_pct`);
  await db.pg.exec("SET ROLE kontomate_app");
  // Visitors land in a full account (demo.load: three months of sample data). Settings → Your data can clear it,
  // which shows the empty account with the welcome guide.
  await db.finance("demo.load", {});
  return db;
}

let ready: Promise<Db> | null = null;
/** Starts Postgres once; every /api call waits for it. */
export const demoDb = () => (ready ??= start());

/** What the demo answers itself: no AI, no network, nothing on disk. */
function demoRoutes(db: Db): Record<string, Handler> {
  return {
    // No AI key in the demo: a canned answer built from the real net worth.
    "POST /api/assistant": async (b) => {
      const nw = (await db.one<{ r: { total_eur: unknown; cash_eur: unknown; investments_eur: unknown } }>("SELECT api.net_worth_now() AS r"))!.r;
      const reply = t("demo.assistantReply", { total: formatEur(nw.total_eur), cash: formatEur(nw.cash_eur), investments: formatEur(nw.investments_eur) });
      const attachments = Array.isArray(b.attachments) ? (b.attachments as { name?: string; mime?: string }[]) : [];
      await db.one("SELECT api.chat_save('user', $1, $2::jsonb, 'app', 1)", [str(b.message) || "📷", JSON.stringify(attachments.map((a) => ({ name: a.name, mime: a.mime })))]);
      await db.one("SELECT api.chat_save('assistant', $1, NULL, 'app', 1)", [reply]);
      return [200, { reply }];
    },
    "POST /api/categorize": async () => [200, { ok: true, updated: 0, remaining: 0 }],
    // Statement import: the same sample rows whatever the file, for the review step.
    "POST /api/import-extract": async (b) => {
      const notes = t("demo.importNotes");
      if (b.kind === "purchases") {
        const name = str((b.file as Body | undefined)?.name) || "order.pdf";
        const ref = String(9_200_000 + [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 99_991, 7));
        return [200, { platform: "Tavex", currency: "EUR", notes, rows: [
          { date: day(14), ref, line: 1, symbol: "XAU", name: "Tavex 1 g gold bar", asset_class: "gold", quantity: 1, unit_price: 145, total: 145, currency: "EUR" }] }];
      }
      if (b.kind === "holdings") return [200, { platform: "Revolut", currency: "EUR", notes, rows: [
        { symbol: "NVDA", name: "NVIDIA", asset_class: "stock", quantity: 5, avg_cost: 98.5, price: 132.1, currency: "USD" },
        { symbol: "SOL", name: "Solana", asset_class: "crypto", quantity: 12, avg_cost: 120, price: 155, currency: "EUR" }] }];
      return [200, { platform: "Revolut", currency: "EUR", notes, rows: [
        { date: day(3), amount: -23.5, description: "Uber" }, { date: day(5), amount: -64.2, description: "Zara" }, { date: day(8), amount: 2450, description: "Salary" }] }];
    },
    // The canned assistant and import stand in for an AI, so the "add an AI key" notices stay away.
    "POST /api/ai": async (b) => (b.action === undefined || b.action === "status" ? [200, { configured: true, available: true }] : download()),
    // Banks and platforms: the page shows how connecting works; doing it needs the app.
    "POST /api/connections": async (b) => (b.action === "status"
      ? [200, { secure_storage: true, platforms: [], enable_banking: null, redirect_url: "https://127.0.0.1:47615/bank-callback", bank_pending: false, last_bank: null }]
      : download()),
    // Desktop-only features (Settings hides their panels in the demo).
    "POST /api/backup": async () => download(),
    "POST /api/lock": async (b) => (b.action === "status" ? [200, { enabled: false, locked: false, idle_minutes: 0, wait_seconds: 0 }] : download()),
    "POST /api/mcp": async (b) => (b.action === "info" ? [200, { available: false, demo: true }] : download()),
    "POST /api/transcribe": async () => download(),
  };
}

let handlers: Promise<Record<string, Handler>> | null = null;
const routes = () => (handlers ??= demoDb().then((db) => ({ ...createRoutes({ db }), ...demoRoutes(db) })));

/** Answers one /api call. Unknown routes are 404, as in the app. */
export async function handleDemoApi(method: string, pathname: string, body: Body): Promise<Result> {
  const handler = (await routes())[`${method} ${pathname}`];
  if (!handler) return [404, { error: "not_found" }];
  try {
    return await handler(body);
  } catch (e) {
    return [400, { error: e instanceof Error ? e.message : String(e) }];
  }
}
