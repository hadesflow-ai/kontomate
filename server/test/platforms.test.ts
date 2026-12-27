/**
 * The platform readers against recorded-style answers, no network: nothing counted twice, nothing removed because one
 * request failed, every page read, and a key that can do more than read refused.
 * Run: npm run test:server
 */
import { fetchBinance } from "../connections/platforms/binance";
import { fetchBybit } from "../connections/platforms/bybit";
import { fetchCoinbase } from "../connections/platforms/coinbase";
import { fetchEtoro } from "../connections/platforms/etoro";
import { fetchIbkr } from "../connections/platforms/ibkr";
import { fetchKraken, krakenAsset } from "../connections/platforms/kraken";
import { fetchTrading212 } from "../connections/platforms/trading212";
import { runSync } from "../connections/sync";
import type { Env, SyncBatch } from "../connections/types";
import type { Db } from "../db";
import { check, done } from "./harness";

const realFetch = globalThis.fetch, realWarn = console.warn;
console.warn = () => {};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

type Call = { host: string; path: string; q: URLSearchParams; body: URLSearchParams; headers: Headers; n: number };
type Handler = (c: Call) => Response | undefined;
let calls: Call[] = [];
/** Reads a platform with `handler` as the internet: the batch, or the error's message. */
async function read(fetcher: (env: Env) => Promise<SyncBatch>, env: Record<string, string>, handler: Handler) {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(String(input));
    const c: Call = { host: u.host, path: u.pathname, q: u.searchParams, body: new URLSearchParams(typeof init.body === "string" ? init.body : ""), headers: new Headers(init.headers), n: 0 };
    c.n = calls.filter((x) => x.path === c.path).length + 1;
    calls.push(c);
    return handler(c) ?? json({ msg: `not faked: ${u.pathname}`, error: ["EGeneral:Unknown method"], retCode: 10001 }, 404);
  }) as typeof fetch;
  try {
    const batch = await fetcher(env as unknown as Env);
    const a = batch.accounts[0];
    return { batch, account: a, held: Object.fromEntries((a.holdings ?? []).map((h) => [h.asset.symbol, Math.round(h.quantity * 1e6) / 1e6])), error: "" };
  } catch (e) {
    return { batch: null, account: null, held: {} as Record<string, number>, error: (e as Error).message };
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// --- Binance -------------------------------------------------------------------------------------------------------------
{
  const env = { BINANCE_API_KEY: "k", BINANCE_API_SECRET: "s" };
  const spot = [{ asset: "BTC", free: "0.1", locked: "0" }, { asset: "LDBTC", free: "1", locked: "0" }, { asset: "LDO", free: "5", locked: "0" }];
  const readOnly = { ipRestrict: true, enableReading: true, enableFixReadOnly: true, enableWithdrawals: false, enableSpotAndMarginTrading: false, createTime: 1 };
  const binance = (over: Handler = () => undefined): Handler => (c) => over(c) ?? ({
    "/sapi/v1/account/apiRestrictions": () => json(readOnly),
    "/api/v3/account": () => json({ balances: spot }),
    "/sapi/v1/simple-earn/flexible/position": () => json({ rows: [{ asset: "BTC", totalAmount: "1" }], total: 1 }),
    "/sapi/v1/simple-earn/locked/position": () => json({ rows: [{ asset: "ETH", amount: "2" }], total: 1 }),
    "/sapi/v1/asset/get-funding-asset": () => json([]),
    "/api/v3/ticker/price": () => json([{ symbol: "BTCUSDT", price: "100000" }, { symbol: "ETHUSDT", price: "4000" }, { symbol: "LDOUSDT", price: "2" }]),
    "/api/v3/ticker/24hr": () => json([]),
  } as Record<string, () => Response>)[c.path]?.();

  let r = await read(fetchBinance, env, binance());
  check("Binance: savings (Simple Earn) count once, and Lido (LDO) isn't taken for savings", same(r.held, { BTC: 1.1, LDO: 5, ETH: 2 }), r);
  r = await read(fetchBinance, env, binance((c) => (c.path.includes("simple-earn") ? json({ code: -2015, msg: "Invalid API-key, IP, or permissions for action." }, 401) : undefined)));
  check("…a key that may not read savings: they are taken from the spot wallet", same(r.held, { BTC: 1.1, LDO: 5 }), r);
  r = await read(fetchBinance, env, binance((c) => (c.path.includes("flexible") ? json({ rows: [], total: 0 }) : undefined)));
  check("…savings that only the spot wallet lists aren't lost", same(r.held, { BTC: 1.1, LDO: 5, ETH: 2 }), r);
  for (const [what, answer] of [["a server error", () => json({ code: -1001, msg: "Internal error" }, 500)], ["Binance's own 'try later'", () => json({ code: -1008, msg: "Server is currently overloaded" }, 400)],
    ["its firewall", () => new Response("<html>", { status: 403 })], ["a dead connection", () => { throw new TypeError("fetch failed"); }]] as [string, () => Response][]) {
    r = await read(fetchBinance, env, binance((c) => (c.path.endsWith("locked/position") ? answer() : undefined)));
    check(`…${what} on one wallet: nothing is stored, so its coins stay`, r.batch === null && r.error !== "", r);
  }
  const many = Array.from({ length: 230 }, (_, i) => ({ asset: `C${i}X`, totalAmount: "10" }));
  r = await read(fetchBinance, env, binance((c) => (c.path.endsWith("flexible/position") ? json({ rows: many.slice((Number(c.q.get("current") ?? 1) - 1) * 100, Number(c.q.get("current") ?? 1) * 100), total: 230 }) : undefined)));
  check("…every page of the savings is read", Object.keys(r.held).filter((s) => /^C\d+X$/.test(s)).length === 230 && r.account?.replace_holdings === true, Object.keys(r.held).length);
  for (const right of ["enableWithdrawals", "enableSpotAndMarginTrading", "enableFixApiTrade", "enablePortfolioMarginTrading", "enableSomethingNew"]) {
    r = await read(fetchBinance, env, binance((c) => (c.path.endsWith("apiRestrictions") ? json({ ...readOnly, [right]: true }) : undefined)));
    check(`…a key with ${right} is refused`, r.error === `binance_key_rights:${right}`, r.error);
  }
  r = await read(fetchBinance, env, binance((c) => (c.path.endsWith("apiRestrictions") ? json({}) : undefined)));
  check("…a key whose rights Binance doesn't name is refused", r.error === "exchange_rights_unknown:Binance", r.error);
  r = await read(fetchBinance, env, binance((c) => (c.host === "api.binance.com" ? new Response("<html>", { status: 403 }) : undefined)));
  check("…blocked on one address: the next one is asked", same(r.held, { BTC: 1.1, LDO: 5, ETH: 2 }), r);
}

// --- Bybit ---------------------------------------------------------------------------------------------------------------
{
  const env = { BYBIT_API_KEY: "k", BYBIT_API_SECRET: "s" };
  const ok = (result: unknown) => json({ retCode: 0, retMsg: "OK", result });
  const bybit = (over: Handler = () => undefined): Handler => (c) => over(c) ?? ({
    "/v5/user/query-api": () => ok({ readOnly: 1 }),
    "/v5/account/wallet-balance": () => ok({ list: [{ coin: [{ coin: "BTC", walletBalance: "1", usdValue: "100000" }] }] }),
    "/v5/asset/transfer/query-account-coins-balance": () => ok({ balance: [{ coin: "BTC", walletBalance: "2" }] }),
  } as Record<string, () => Response>)[c.path]?.();
  const fund = (answer: () => Response) => bybit((c) => (c.path.includes("coins-balance") ? answer() : undefined));

  let r = await read(fetchBybit, env, bybit());
  check("Bybit: trading and funding wallet together", same(r.held, { BTC: 3 }), r);
  r = await read(fetchBybit, env, fund(() => json({ retCode: 10005, retMsg: "Permission denied" })));
  check("…a key without the funding wallet: the trading wallet alone", same(r.held, { BTC: 1 }), r);
  r = await read(fetchBybit, env, fund(() => json({ retCode: 10016, retMsg: "Server error" })));
  check("…a server error on the funding wallet: nothing is stored, so its coins stay", r.batch === null && r.error !== "", r);
  r = await read(fetchBybit, env, fund(() => new Response("bad gateway", { status: 502 })));
  check("…a bad gateway as well", r.batch === null && r.error !== "", r);
  r = await read(fetchBybit, env, bybit((c) => (c.path.endsWith("query-api") ? ok({ readOnly: 0 }) : undefined)));
  check("…a key that can trade is refused", r.error === "exchange_key_rights:Bybit", r.error);
  r = await read(fetchBybit, env, bybit((c) => (c.host === "api.bybit.com" ? json({ retCode: 10003, retMsg: "API key is invalid." }) : undefined)));
  check("…a key of the European site is read there", same(r.held, { BTC: 3 }) && calls.filter((c) => c.path !== "/v5/user/query-api").every((c) => c.host === "api.bybit.eu"), { r, hosts: calls.map((c) => c.host) });
  r = await read(fetchBybit, env, bybit((c) => (c.host === "api.bybit.com" ? new Response("<html>", { status: 403 }) : undefined)));
  check("…also when the main site is closed to the user's country", same(r.held, { BTC: 3 }), r);
  r = await read(fetchBybit, env, () => json({ retCode: 10003, retMsg: "API key is invalid." }));
  check("…a key neither site knows: said so", r.error === "bybit_key_unknown", r.error);
}

// --- Kraken --------------------------------------------------------------------------------------------------------------
{
  const env = { KRAKEN_API_KEY: "k", KRAKEN_API_SECRET: btoa("secret") };
  const names = Object.entries({ "DOT28.S": "DOT", "SOL03.S": "SOL", "ATOM21.S": "ATOM", "KSM07.S": "KSM", "DOT.S": "DOT", "ETH2.S": "ETH", ETH2: "ETH", "XBT.F": "BTC", "XBT.M": "BTC", XXBT: "BTC", "USD.HOLD": "USD", "ZEUR": "EUR", C98: "C98", "1INCH": "1INCH", "SOL.F": "SOL", "TSLAX.T": "TSLAX.T" });
  const wrong = names.filter(([code, name]) => krakenAsset(code) !== name).map(([code, name]) => `${code} → ${krakenAsset(code)} (expected ${name})`);
  check("Kraken: staked and rewarded coins under their own name", wrong.length === 0, wrong);
  const kraken = (permissions: unknown, over: Handler = () => undefined): Handler => (c) => over(c) ?? ({
    "/0/private/Balance": () => json({ error: [], result: { "DOT28.S": "10", DOT: "1", XXBT: "0.5" } }),
    "/0/private/GetApiKeyInfo": () => (permissions === null ? json({ error: ["EGeneral:Unknown method"] }) : json({ error: [], result: { permissions } })),
    "/0/private/AddOrder": () => json({ error: ["EGeneral:Permission denied"] }),
    "/0/private/WithdrawInfo": () => json({ error: ["EGeneral:Permission denied"] }),
  } as Record<string, () => Response>)[c.path]?.();

  let r = await read(fetchKraken, env, kraken(["query-funds", "query-ledger"]));
  check("…a key that only reads: bonded DOT added to DOT, the order endpoint never touched", same(r.held, { DOT: 11, BTC: 0.5 }) && !calls.some((c) => c.path.endsWith("AddOrder")), { r, calls: calls.map((c) => c.path) });
  for (const right of ["modify-trades", "withdraw-funds", "earn-funds", "something-new"]) {
    r = await read(fetchKraken, env, kraken(["query-funds", right]));
    check(`…a key with ${right} is refused`, r.error.startsWith("exchange_key_rights:Kraken"), r.error);
  }
  r = await read(fetchKraken, env, kraken(null));
  check("…without that list the two test calls decide", same(r.held, { DOT: 11, BTC: 0.5 }) && calls.some((c) => c.path.endsWith("AddOrder")), r);
  r = await read(fetchKraken, env, kraken(null, (c) => (c.path.endsWith("WithdrawInfo") ? json({ error: ["EFunding:Unknown withdraw key"] }) : undefined)));
  check("…and a key that may withdraw is refused", r.error.startsWith("exchange_key_rights:Kraken"), r.error);
  r = await read(fetchKraken, env, kraken(null, (c) => (c.path.endsWith("AddOrder") ? json({ error: ["EService:Unavailable"] }) : undefined)));
  check("…Kraken being down isn't reported as a key that can trade", r.batch === null && !r.error.startsWith("exchange_key_rights"), r.error);
  r = await read(fetchKraken, env, kraken(null, (c) => (c.path.endsWith("AddOrder") ? json({ error: ["EAPI:Invalid nonce"] }) : undefined)));
  check("…nor is a nonce that Kraken didn't take", r.batch === null && !r.error.startsWith("exchange_key_rights"), r.error);
  r = await read(fetchKraken, env, kraken(["query-funds"], (c) => { if (c.path.endsWith("Balance") && c.n === 1) throw new TypeError("fetch failed"); return undefined; }));
  const nonces = calls.filter((c) => c.path.endsWith("Balance")).map((c) => Number(c.body.get("nonce")));
  check("…a connection that breaks once is tried again, signed anew", same(r.held, { DOT: 11, BTC: 0.5 }) && nonces.length === 2 && nonces[1] > nonces[0], { r, nonces });
}

// --- Coinbase ------------------------------------------------------------------------------------------------------------
{
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))))}\n-----END PRIVATE KEY-----`;
  const env = { COINBASE_API_KEY_NAME: "organizations/x/apiKeys/y", COINBASE_API_PRIVATE_KEY: pem };
  const rights = { can_view: true, can_trade: false, can_transfer: false };
  const coins = (n: number) => json({ accounts: [{ currency: `C${n}`, available_balance: { value: "1" } }], has_next: n < 15, cursor: `p${n}` });
  const coinbase = (perms: unknown, page: Handler): Handler => (c) => (c.path.endsWith("key_permissions") ? json(perms) : page(c));
  const pages: Handler = (c) => coins(Number((c.q.get("cursor") ?? "p0").slice(1)) + 1);

  let r = await read(fetchCoinbase, env, coinbase(rights, pages));
  check("Coinbase: every page of accounts", Object.keys(r.held).length === 15 && r.account?.replace_holdings === true, r.held);
  r = await read(fetchCoinbase, env, coinbase(rights, () => json({ accounts: [{ currency: "BTC", available_balance: { value: "1" } }], has_next: true, cursor: "again" })));
  check("…a list that never ends: nothing is stored, so nothing is removed or counted twice", r.error === "service_bad_answer:Coinbase" && calls.length < 10, { r, n: calls.length });
  r = await read(fetchCoinbase, env, coinbase({ can_view: true }, pages));
  check("…a key whose rights Coinbase doesn't name is refused", r.error === "exchange_rights_unknown:Coinbase", r.error);
  r = await read(fetchCoinbase, env, coinbase({ ...rights, can_trade: true }, pages));
  check("…a key that can trade is refused", r.error === "exchange_key_rights:Coinbase (trade)", r.error);
}

// --- Trading 212 ---------------------------------------------------------------------------------------------------------
{
  const env = { TRADING212_API_KEY: "k", TRADING212_API_SECRET: "s" };
  const dividends = "/api/v0/equity/history/dividends";
  const t212 = (page: (n: number, c: Call) => Response): Handler => (c) => {
    if (c.path.endsWith("/account/summary")) return json({ id: 1, currency: "EUR", cash: { availableToTrade: 300 } });
    if (c.path.endsWith("/positions")) return json([{ instrument: { ticker: "VWCEd_EQ", name: "Vanguard UCITS ETF", isin: "IE00BK5BQT80", currency: "EUR" }, quantity: 10, averagePricePaid: 110, currentPrice: 120, walletImpact: { currency: "EUR", currentValue: 1200, totalCost: 1100 } }]);
    return c.path === dividends ? page(Number(c.q.get("cursor") ?? 0), c) : undefined;
  };
  const page = (n: number, last: number) => json({ items: [{ reference: `d${n}`, ticker: "VWCEd_EQ", amount: 1, currency: "EUR", paidOn: "2026-11-01T00:00:00Z" }], nextPagePath: n < last ? `${dividends}?limit=50&cursor=${n + 1}` : null });

  let r = await read(fetchTrading212, env, t212((n) => page(n, 11)));
  check("Trading 212: every page of dividends, to the oldest", r.account?.income?.length === 12 && !r.batch?.incomplete, r.account?.income?.length);
  const soon = String(Math.floor(Date.now() / 1000) + 1);
  r = await read(fetchTrading212, env, t212((n, c) => (n === 2 && calls.filter((x) => x.q.get("cursor") === "2").length === 1 ? json({}, 429, { "x-ratelimit-reset": soon }) : c && page(n, 4))));
  check("…its limit per minute: waits, then reads on", r.account?.income?.length === 5 && !r.batch?.incomplete, { n: r.account?.income?.length, i: r.batch?.incomplete });
  r = await read(fetchTrading212, env, t212((n) => (n < 2 ? page(n, 4) : json({}, 500))));
  check("…dividends that can't be read to the end: positions and cash are stored, and it says so", same(r.held, { VWCE: 10 }) && r.account?.income?.length === 2 && r.batch?.incomplete === "sync_incomplete:Trading 212", r);

  // The same through the sync: stored first, then the note (storing clears the connection's error).
  const done: [string, Record<string, unknown>][] = [];
  const db = { internal: async (method: string, params: Record<string, unknown>) => { done.push([method, params]); return {}; } } as unknown as Db;
  const [result] = await runSync(db, env as unknown as Env, "trading212");
  check("…and the connection shows it after the sync", result.ok === false && result.error === "sync_incomplete:Trading 212" && !!result.stored && done[0][0] === "sync.store" && !("incomplete" in done[0][1]) && done.length > 1 && JSON.stringify(done[1][1]).includes("sync_incomplete:Trading 212"), { result, done: done.map((d) => d[0]) });
}

// --- What a failed sync says -------------------------------------------------------------------------------------------------
{
  const env = { KRAKEN_API_KEY: "k", KRAKEN_API_SECRET: btoa("secret") };
  /** One sync of Kraken with an answer or a database that fails: what is noted for the user, and what is logged. */
  const said = async (handler: Handler, stored: () => unknown = () => ({})) => {
    const logged: string[] = [];
    await read(fetchKraken, env, handler);
    const db = { internal: async (method: string) => (method === "sync.store" ? stored() : {}) } as unknown as Db;
    const [r] = await runSync(db, env as unknown as Env, "kraken", undefined, null, (m) => logged.push(m));
    return { error: r.error, logged: logged.join("\n") };
  };
  const fine: Handler = (c) => c.path.endsWith("Balance") ? json({ error: [], result: { XXBT: "0.5" } }) : json({ error: ["EGeneral:Permission denied"] });
  const failing = (code: string, message: string) => () => { throw Object.assign(new Error(message), { code }); };
  let r = await said(fine, failing("22P02", 'invalid input syntax for type numeric: "x"'));
  check("a value the database refuses: a text for the user, the reason in the log", r.error === "service_bad_answer:Kraken" && r.logged.includes("invalid input syntax"), r);
  r = await said(fine, () => { throw new TypeError("Cannot read properties of undefined (reading 'map')"); });
  check("…the same for a mistake in the code", r.error === "service_bad_answer:Kraken" && r.logged.includes("reading 'map'"), r);
  r = await said(fine, failing("P0001", "invalid_asset_class"));
  check("…a code of the database stays", r.error === "invalid_asset_class" && !r.logged, r);
  r = await said((c) => c.path.endsWith("Balance") ? json({ error: ["EGeneral:Temporary lockout"] }) : fine(c));
  check("…and so do the platform's own words", r.error === "Kraken: EGeneral:Temporary lockout", r);
}

// --- Interactive Brokers, eToro ------------------------------------------------------------------------------------------
{
  const env = { IBKR_FLEX_TOKEN: "secret-token", IBKR_FLEX_QUERY_ID: "1" };
  const report = '<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1"><AccountInformation accountId="U1" currency="EUR"/><OpenPositions><OpenPosition symbol="VWCE" description="VANGUARD UCITS ETF" assetCategory="STK" currency="EUR" position="3" markPrice="120" positionValue="360"/></OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>';
  const send = (url: string): Handler => (c) => new Response(c.path.endsWith("SendRequest") ? `<FlexStatementResponse><Status>Success</Status><ReferenceCode>77</ReferenceCode><Url>${url}</Url></FlexStatementResponse>` : report);
  const [away, home] = await Promise.all([1].map(() => read(fetchIbkr, env, send("https://interactivebrokers.com.evil.example/Get")))).then(async ([a]) => [{ r: a, hosts: calls.map((c) => c.host) }, { r: await read(fetchIbkr, env, send("https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement")), hosts: calls.map((c) => c.host) }]);
  check("Interactive Brokers: the token goes only to its own addresses, whatever the first answer says", away.hosts.every((h) => h.endsWith(".interactivebrokers.com")) && same(away.r.held, { VWCE: 3 }), away);
  check("…and to the second address when it is one of them", home.r.held.VWCE === 3 && calls.at(-1)?.host === "gdcdyn.interactivebrokers.com", calls.map((c) => c.host));

  const etoro = (lookup: () => Response): Handler => (c) => (c.path.endsWith("/pnl") ? json({ clientPortfolio: { credit: 5, positions: [{ instrumentID: 1001, units: 2, amount: 300, openRate: 150, isBuy: true, unrealizedPnL: { pnL: 20, closeRate: 160 } }] } }) : lookup());
  const keys = { ETORO_API_KEY: "a", ETORO_USER_KEY: "b" };
  let r = await read(fetchEtoro, keys, etoro(() => json({ results: [{ instrumentId: 1001, symbol: "AAPL", displayName: "Apple", type: "Stocks" }] })));
  check("eToro: a position under its symbol", r.held.AAPL === 2, r);
  r = await read(fetchEtoro, keys, etoro(() => json({ message: "down" }, 503)));
  check("…the list of names can't be read for a moment: nothing is stored, so no position is renamed", r.batch === null && r.error !== "", r);
}

globalThis.fetch = realFetch;
console.warn = realWarn;
done();
