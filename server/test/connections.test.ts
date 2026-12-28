/**
 * Connections with fake platform and Enable Banking APIs (no network, no real keys): the key store, a platform key
 * checked and saved, the user's own Enable Banking application, a bank connected through the local callback, sync,
 * disconnect and delete-all. Run: npm run test:server
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { openDb, type Db } from "../db";
import { SCHEMA } from "../app";
import { createRoutes, runRoute, type Body } from "../routes";
import { createKeyStore, type KeyStore } from "../connections/keys";
import { createConnections, REDIRECT_URL } from "../connections/service";
import type { KeyCodec } from "../ai/config";
import { check, done } from "./harness";

// --- A fake internet: Trading 212 and Enable Banking ------------------------------------------------------------
const realFetch = globalThis.fetch;
const seen: { url: string; init?: RequestInit }[] = [];
let t212Status = 200;
const last = (p: (s: { url: string; init?: RequestInit }) => boolean) => [...seen].reverse().find(p);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push({ url, init });
  const u = new URL(url);
  if (u.host === "live.trading212.com") {
    if (t212Status !== 200) return json({ code: "Unauthorized" }, t212Status);
    if (u.pathname.endsWith("/account/summary")) return json({ id: 1, currency: "EUR", totalValue: 1500, cash: { availableToTrade: 300, inPies: 0, reservedForOrders: 0 } });
    if (u.pathname.endsWith("/positions")) return json([{ instrument: { ticker: "VWCEd_EQ", name: "Vanguard FTSE All-World UCITS ETF", isin: "IE00BK5BQT80", currency: "EUR" },
      quantity: 10, averagePricePaid: 110, currentPrice: 120, walletImpact: { currency: "EUR", currentValue: 1200, totalCost: 1100, unrealizedProfitLoss: 100 } }]);
    if (u.pathname.includes("/dividends")) return json({ items: [], nextPagePath: null });
  }
  if (u.host === "api.enablebanking.com") {
    if (u.pathname === "/aspsps") return json({ aspsps: [{ name: "UBB", country: "BG", maximum_consent_validity: 180 * 86400 }] });
    if (u.pathname === "/auth") return json({ url: "https://bank.example/consent?x=1" });
    if (u.pathname === "/sessions" && init?.method === "POST") return json({ session_id: "sess-42", aspsp: { name: "UBB", country: "BG" },
      access: { valid_until: new Date(Date.now() + 90 * 864e5).toISOString() }, accounts: [{ uid: "acc-1", name: "Current account", currency: "EUR", account_id: { iban: "BG80UBBS88881000005501" } }] });
    if (u.pathname.startsWith("/sessions/") && init?.method === "DELETE") return json({});
    if (u.pathname.endsWith("/balances")) return json({ balances: [{ balance_amount: { amount: "2450.10", currency: "EUR" }, balance_type: "ITAV" }] });
    if (u.pathname.endsWith("/transactions")) return json({ transactions: [
      { entry_reference: "e1", transaction_amount: { amount: "23.40", currency: "EUR" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-12-01", remittance_information: ["LIDL SOFIA"] },
      { entry_reference: "e2", transaction_amount: { amount: "2800.00", currency: "EUR" }, credit_debit_indicator: "CRDT", status: "BOOK", booking_date: "2026-12-02", remittance_information: ["Salary"] },
    ], continuation_key: null });
  }
  return json({ error: "not faked: " + url }, 404);
}) as typeof fetch;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-conn-test-"));
const db: Db = await openDb({ schema: SCHEMA });
// A codec that marks what it encrypted, to see that nothing is stored in clear.
const codec: KeyCodec = { secure: true, encrypt: async (s) => "enc:" + Buffer.from(s).toString("base64"), decrypt: async (s) => ({ plain: Buffer.from(s.slice(4), "base64").toString() }) };
const keyFile = path.join(tmp, "connections.json");
const keys: KeyStore = createKeyStore(keyFile, codec, REDIRECT_URL);
const connections = createConnections({ db, keys });
const routes = createRoutes({ db, connections });
const call = async (body: Body) => {
  const [status, data] = await runRoute(routes["POST /api/connections"], body, () => {});
  return { status, data: data as Record<string, unknown> };
};
const count = async (sql: string) => (await db.one<{ n: number }>(sql))?.n ?? -1;

try {
  // --- Platforms ------------------------------------------------------------------------------------------------
  let r = await call({ action: "status" });
  check("status: no keys, the redirect URL and secure storage", Array.isArray(r.data.platforms) && (r.data.platforms as unknown[]).length === 0
    && r.data.redirect_url === "https://127.0.0.1:47615/bank-callback" && r.data.secure_storage === true, r);
  r = await call({ action: "save_platform", provider: "robinhood", fields: {} });
  check("an unknown platform is refused", r.data.error === "invalid_provider", r);
  r = await call({ action: "save_platform", provider: "trading212", fields: { api_key: "T212KEY1234" } });
  check("a missing field is named", r.data.error === "missing_field:api_secret", r);

  t212Status = 401;
  r = await call({ action: "save_platform", provider: "trading212", fields: { api_key: "WRONGKEY", api_secret: "x" } });
  check("a key the platform refuses isn't saved", r.status >= 400 && keys.status().platforms.length === 0, r);
  t212Status = 200;
  r = await call({ action: "save_platform", provider: "trading212", fields: { api_key: "T212KEY1234", api_secret: "SECRET5678" } });
  check("a good key: read first, then saved; positions stored", r.status === 200 && keys.status().platforms[0]?.hint === "1234"
    && (await count("SELECT count(*)::int AS n FROM holdings h JOIN accounts a ON a.id = h.account_id JOIN connections c ON c.id = a.connection_id WHERE c.provider = 'trading212'")) === 1, r);
  const file = fs.readFileSync(keyFile, "utf8");
  check("connections.json holds no key in clear", !file.includes("T212KEY1234") && !file.includes("SECRET5678") && file.includes("enc:"), file.slice(0, 200));
  const auth = (last((s) => s.url.includes("trading212"))?.init?.headers as Record<string, string>)?.Authorization;
  check("the key goes only to Trading 212, as its Basic auth", auth === `Basic ${btoa("T212KEY1234:SECRET5678")}`, auth);
  check("the database holds no key either", (await count("SELECT count(*)::int AS n FROM user_settings WHERE value::text LIKE '%T212KEY%'")) === 0, null);

  r = await call({ action: "sync", provider: "trading212" });
  check("Sync reads the platform again", r.status === 200 && (r.data.results as { ok: boolean }[])[0]?.ok === true, r);

  // --- The user's Enable Banking application ----------------------------------------------------------------------
  r = await call({ action: "banks", country: "BG" });
  check("banks without an application: bank_app_missing", r.data.error === "bank_app_missing", r);
  r = await call({ action: "set_bank_app", app_id: "not-an-id", private_key: "x" });
  check("an app id that isn't one is refused", r.data.error === "invalid_app_id", r);
  r = await call({ action: "set_bank_app", app_id: "5b3c6d1e-2f4a-4b5c-8d9e-0a1b2c3d4e5f", private_key: "hello" });
  check("a file that isn't a key is refused", r.data.error === "invalid_private_key", r);
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  r = await call({ action: "set_bank_app", app_id: "5b3c6d1e-2f4a-4b5c-8d9e-0a1b2c3d4e5f", private_key: pem });
  const jwt = String((last((s) => s.url.includes("/aspsps"))?.init?.headers as Headers | undefined)?.get?.("Authorization") ?? "");
  check("the application is checked with a signed request (an RSA key in either PEM format) and saved",
    r.status === 200 && keys.status().enable_banking?.hint === "4e5f" && jwt.startsWith("Bearer ey"), { r, jwt: jwt.slice(0, 20) });
  check("…and its private key isn't in the file in clear", !fs.readFileSync(keyFile, "utf8").includes("PRIVATE KEY"), null);

  // --- Connecting a bank through the local callback --------------------------------------------------------------
  r = await call({ action: "connect_bank", bank: "UBB", country: "BG", language: "bg" });
  const auth2 = JSON.parse(String(last((s) => s.url.endsWith("/auth"))?.init?.body ?? "{}"));
  check("connect_bank: the bank's consent URL; the redirect is https on this computer; 180 days; the user's language",
    r.data.url === "https://bank.example/consent?x=1" && auth2.redirect_url === REDIRECT_URL && auth2.language === "bg"
      && new Date(auth2.access.valid_until).getTime() > Date.now() + 170 * 864e5, auth2);
  check("…and waits for the bank", (await call({ action: "status" })).data.bank_pending === true, null);

  r = await call({ action: "finish_bank", url: "https://example.com/" });
  check("a pasted address without code and state is refused", r.data.error === "bank_url_invalid", r);
  r = await call({ action: "finish_bank", url: `${REDIRECT_URL}?code=abc&state=forged` });
  check("an address with someone else's state is refused", r.data.error === "invalid_state"
    && (await count("SELECT count(*)::int AS n FROM connections WHERE provider = 'enable_banking'")) === 0, r);
  check("…and the real one is still pending", (await call({ action: "status" })).data.bank_pending === true, null);

  const state = JSON.parse(String(last((s) => s.url.endsWith("/auth"))?.init?.body ?? "{}")).state as string;
  const pastedUrl = `  ${REDIRECT_URL}?state=${encodeURIComponent(state)}&code=the-code#x \n`;
  const fin = await call({ action: "finish_bank", url: pastedUrl });
  const st = (await call({ action: "status" })).data as { bank_pending: boolean; last_bank: { ok: boolean; bank: string; accounts: number } };
  const tx = await db.all<{ amount: string; description: string }>("SELECT amount::text, description FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN connections c ON c.id = a.connection_id WHERE c.provider = 'enable_banking' ORDER BY booked_at");
  check("the bank sends the browser back: consent stored, accounts and transactions read (debit negative)",
    fin.data.ok === true && !st.bank_pending && st.last_bank?.ok === true && st.last_bank.bank === "UBB"
      && tx.length === 2 && Number(tx[0].amount) === -23.4 && Number(tx[1].amount) === 2800, { st, tx });
  const sessionPost = last((s) => s.url.endsWith("/sessions"));
  check("…the user was present: PSU headers sent with the first read", !!(last((s) => s.url.endsWith("/balances"))?.init?.headers as Headers)?.get?.("Psu-Ip-Address") && !!sessionPost, null);
  const again = await call({ action: "finish_bank", url: pastedUrl });
  check("the same address can't be used twice", again.data.error === "invalid_state", again);

  // Scheduled sync: not present, so no PSU headers (the bank's unattended limit applies).
  seen.length = 0;
  r = await call({ action: "status" });
  await connections.sync(null, null, false);
  const bal = seen.find((s) => s.url.endsWith("/balances"));
  check("a background sync reads the bank without PSU headers", !!bal && !(bal.init?.headers as Headers)?.get?.("Psu-Ip-Address"), null);

  // --- Disconnect and delete-all ---------------------------------------------------------------------------------
  r = await call({ action: "remove_platform", provider: "trading212" });
  check("removing a key: forgotten, the platform's accounts hidden, history kept", keys.status().platforms.length === 0
    && (await count("SELECT count(*)::int AS n FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE c.provider = 'trading212' AND a.is_hidden AND c.status = 'revoked'")) === 1, r);
  r = await call({ action: "remove_bank", session_id: "sess-42" });
  check("disconnecting a bank closes its consent at Enable Banking", r.status === 200 && seen.some((s) => s.url.endsWith("/sessions/sess-42") && s.init?.method === "DELETE")
    && (await count("SELECT count(*)::int AS n FROM connections WHERE provider = 'enable_banking' AND status = 'revoked'")) === 1, r);
  const [ds] = await runRoute(routes["POST /api/data-delete"], { confirm: "ИЗТРИЙ" }, () => {});
  check("delete-all forgets every key too", ds === 200 && keys.status().enable_banking === null && keys.status().platforms.length === 0, ds);
} finally {
  connections.stop();
  globalThis.fetch = realFetch;
  await db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
