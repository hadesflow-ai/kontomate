/**
 * Reading a bank through Enable Banking: what is sent to sync.store (ids, signs, pending, how complete the list is)
 * and what happens when the bank answers with limits, errors or endless pages. A scripted bank, no network.
 * Run: npm run test:server
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../db";
import { SCHEMA } from "../app";
import { createKeyStore } from "../connections/keys";
import { createConnections, REDIRECT_URL } from "../connections/service";
import { syncBankSession, type BankSession } from "../connections/sync";
import type { Env, SyncAccount, SyncBatch, SyncTransaction } from "../connections/types";
import { check, done } from "./harness";

const day = (back: number) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
const IBAN = "BG80UBBS88881000005501";
const OTHER = "BG12UNCR70001521234567";

type Tx = Record<string, unknown>;
/** A payment as the bank lists it. */
const tx = (amount: string, o: Tx = {}): Tx => ({ credit_debit_indicator: "DBIT", status: "BOOK", booking_date: day(3), transaction_amount: { amount, currency: "EUR" }, ...o });
const text = (t: string) => ({ remittance_information: [t] });

// --- The scripted bank --------------------------------------------------------------------------------------------
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ebError = (status: number, error: string) => json({ code: status, message: `bank says ${error}`, error }, status);
const bal = (amount: string, currency = "EUR", type = "ITAV") => ({ name: "b", balance_amount: { amount, currency }, balance_type: type });
interface Bank {
  balances?: (uid: string) => Response;
  transactions?: (uid: string, q: URLSearchParams) => Response;
  accounts?: Record<string, unknown>[];
}
let bank: Bank = {};
let state = "";
const asked: { uid: string; what: string; q: URLSearchParams }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const u = new URL(String(input));
  if (u.pathname === "/aspsps") return json({ aspsps: [{ name: "TestBank", country: "BG", maximum_consent_validity: 180 * 86400 }] });
  if (u.pathname === "/auth") { state = JSON.parse(String(init.body)).state; return json({ url: "https://bank.example/consent" }); }
  if (u.pathname === "/sessions") return json({ session_id: "s1", aspsp: { name: "TestBank", country: "BG" }, access: { valid_until: new Date(Date.now() + 170 * 864e5).toISOString() }, accounts: bank.accounts });
  const m = u.pathname.match(/^\/accounts\/([^/]+)\/(balances|transactions)$/);
  if (!m) return json({}, 404);
  asked.push({ uid: m[1], what: m[2], q: u.searchParams });
  if (m[2] === "balances") return bank.balances?.(m[1]) ?? json({ balances: [bal("100.00")] });
  return bank.transactions?.(m[1], u.searchParams) ?? json({ transactions: [], continuation_key: null });
}) as typeof fetch;

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const env: Env = { ENABLE_BANKING_APP_ID: "0a1b2c3d-1111-2222-3333-444455556666", ENABLE_BANKING_PRIVATE_KEY: privateKey };

/** Database calls in order: what the sync stored, and the errors it noted. */
type Call = { method: string; p: Record<string, unknown> };
type Acc = BankSession["accounts"][number] & { needs_full_read?: boolean };
async function sync(accounts: Partial<Acc>[], next: Bank) {
  bank = next;
  asked.length = 0;
  const calls: Call[] = [], logged: string[] = [];
  const db = { internal: async (method: string, p: Record<string, unknown> = {}) => { calls.push({ method, p: JSON.parse(JSON.stringify(p)) }); return { ok: true }; } } as unknown as Db;
  const s: BankSession = {
    id: 1, session_id: "s1", name: "TestBank", institution: "TestBank", country: "BG", consent_expires_at: null,
    accounts: accounts.map((a, i) => ({ uid: `a${i + 1}`, name: `Account ${i + 1}`, currency: "EUR", iban: "BG…5501", last_booked: null, synced_before: true, ...a })),
  };
  const result = await syncBankSession(db, env, s, 90, undefined, (m) => logged.push(m));
  const batch = calls.find((c) => c.method === "sync.store")?.p as unknown as SyncBatch | undefined;
  return { result, calls, logged: logged.join("\n"), batch, accounts: batch?.accounts ?? [], rows: batch?.accounts[0]?.transactions ?? [], error: calls.find((c) => c.method === "sync.error")?.p };
}
/** A bank whose answers have another shape than the app knows. */
const odd: Bank = { balances: () => json({ balances: [{ amount: "1.00" }] }), transactions: () => json({ transactions: [null], continuation_key: null }) };
const list = (...rows: Tx[]): Bank => ({ transactions: () => json({ transactions: rows, continuation_key: null }) });
/** One listing of the first account. */
const read = async (rows: Tx[], a: Partial<Acc> = {}) => (await sync([a], list(...rows))).rows;
const label = (t: SyncTransaction) => `${t.description}: ${t.amount}`;

try {
  // --- Money out or in ----------------------------------------------------------------------------------------
  {
    const none = { credit_debit_indicator: undefined };
    const own = { iban: IBAN }, other = { iban: OTHER };
    const cases: [string, Tx, number, boolean][] = [
      ["flag DBIT", tx("5.00"), -5, true],
      ["flag CRDT", tx("5.00", { credit_debit_indicator: "CRDT" }), 5, true],
      ["paid from our account (only the short IBAN is known)", tx("700.00", { ...none, debtor_account: own, creditor_account: other }), -700, true],
      ["paid to our account", tx("50.00", { ...none, debtor_account: other, creditor_account: own }), 50, true],
      ["our IBAN with spaces, in small letters", tx("7.00", { ...none, debtor_account: { iban: "bg80 ubbs 8888 1000 0055 01" } }), -7, true],
      ["our IBAN beats a wrong flag", tx("8.00", { credit_debit_indicator: "CRDT", debtor_account: own, creditor_account: other }), -8, true],
      ["both sides end alike: the flag decides", tx("9.00", { credit_debit_indicator: "DBIT", debtor_account: own, creditor_account: { iban: "BG33RZBB91551000775501" } }), -9, true],
      ["a minus sign", tx("-6.00", none), -6, true],
      ["only the payee is named", tx("12.00", { ...none, creditor: { name: "LIDL" } }), -12, true],
      ["only the payer is named", tx("13.00", { ...none, debtor: { name: "Employer Ltd" } }), 13, true],
      ["the account holder is the payee", tx("14.00", { ...none, creditor: { name: "IVANOV  Ivan" }, debtor: { name: "Employer Ltd" } }), 14, true],
      ["the account holder is the payer", tx("15.00", { ...none, creditor: { name: "LIDL" }, debtor: { name: "Ivan Ivanov" } }), -15, true],
      ["nothing says so: the amount as it came, marked", tx("16.00", none), 16, false],
      ["two unknown names: marked", tx("17.00", { ...none, creditor: { name: "A" }, debtor: { name: "B" } }), 17, false],
    ];
    const rows = await read(cases.map(([name, t]) => ({ ...t, ...text(name) })), { name: "Ivan Ivanov" });
    for (const [name, , amount, known] of cases) {
      const r = rows.find((x) => x.description === name);
      check(`direction: ${name}`, r?.amount === amount && r.direction_known === known, r ?? rows.map(label));
    }
    const who = (name: string) => rows.find((r) => r.description === name)?.counterparty;
    check("…the other party is the payee of money out, the payer of money in", who("the account holder is the payee") === "Employer Ltd" && who("the account holder is the payer") === "LIDL", rows.map((r) => r.counterparty));
  }

  // --- Only booked and pending payments count -------------------------------------------------------------------
  {
    const rows = await read([
      tx("1.00", { status: "BOOK", ...text("booked") }),
      tx("2.00", { status: "PDNG", booking_date: null, value_date: day(1), ...text("pending") }),
      tx("3.00", { status: "HOLD", booking_date: null, transaction_date: day(0), ...text("on hold") }),
      tx("4.00", { status: "RJCT", ...text("refused") }),
      tx("5.00", { status: "CNCL", ...text("cancelled") }),
      tx("6.00", { status: "SCHD", booking_date: day(-20), ...text("scheduled") }),
      tx("7.00", { status: "OTHR", ...text("other, with a booking day") }),
      tx("8.00", { status: "OTHR", booking_date: null, value_date: day(1), ...text("other, without one") }),
      tx("9.00", { status: undefined, ...text("no status") }),
      tx("10.00", { status: "BOOK", booking_date: null, value_date: null, ...text("no day at all") }),
    ]);
    const got = rows.map((r) => `${r.description}${r.is_pending ? " (pending)" : ""}`).join(", ");
    check("status: booked and pending payments only", got === "booked, pending (pending), on hold (pending), other, with a booking day, other, without one (pending), no status", got);
  }

  // --- The exact shape, and the ids 0.1.2 may have stored a payment under -------------------------------------------
  /** 0.1.2: transaction_id, else entry_reference, else this hash. */
  const oldHash = (d: string, amount: number, description: string, counterparty: string, pending = false) =>
    "h-" + createHash("sha256").update([d, String(amount), description, counterparty, pending ? "p" : "b"].join("|")).digest("hex").slice(0, 32);
  {
    const payments = [
      tx("23.40", { transaction_id: "t-901", entry_reference: "REF-0000001", creditor: { name: "LIDL" }, ...text("LIDL SOFIA") }),
      tx("2800.00", { credit_debit_indicator: "CRDT", entry_reference: "REF-0000002", booking_date: day(10), debtor: { name: "Employer" }, ...text("Salary") }),
      tx("1.60", { creditor: { name: "Metro" }, ...text("ticket") }),
      tx("1.60", { creditor: { name: "Metro" }, ...text("ticket") }),
    ];
    const full = await sync([{ needs_full_read: true, last_booked: day(1) }], list(...payments));
    const a = full.accounts[0] as SyncAccount;
    check("full read: asks as far back as banks allow, and says so", asked.find((x) => x.what === "transactions")?.q.get("date_from") === day(89)
      && a.complete_from === day(89) && a.sync_version === 2 && full.result.ok, { a: { ...a, transactions: undefined }, asked: asked.map((x) => x.q.toString()) });
    check("account: exactly the agreed fields", Object.keys(a).sort().join() === "balance,complete_from,currency,external_id,iban,kind,name,sync_version,transactions"
      && a.external_id === "a1" && a.iban === "BG…5501" && a.balance?.amount === 100, Object.keys(a));
    const [lidl, salary, m1, m2] = full.rows;
    check("payment: exactly the agreed fields", full.rows.every((r) => Object.keys(r).sort().join() === "amount,booked_at,counterparty,currency,description,direction_known,external_id,is_pending,old_ids"), full.rows);
    check("payment: values", lidl.amount === -23.4 && lidl.booked_at === day(3) && lidl.currency === "EUR" && lidl.counterparty === "LIDL" && lidl.is_pending === false && lidl.direction_known === true, lidl);
    check("old ids: transaction_id, entry_reference and the old hash", ["t-901", "REF-0000001", oldHash(day(3), -23.4, "LIDL SOFIA", "LIDL")].every((id) => lidl.old_ids?.includes(id)), lidl.old_ids);
    check("old ids: also the hash with the sign 0.1.2 got wrong", ["REF-0000002", oldHash(day(10), 2800, "Salary", "Employer")].every((id) => salary.old_ids?.includes(id))
      && !!m1.old_ids?.includes(oldHash(day(3), 1.6, "ticket", "")), { salary, m1 });
    check("old ids: two equal payments keep their old numbers", !!m1.old_ids?.includes(oldHash(day(3), -1.6, "ticket", "Metro")) && !!m2.old_ids?.includes(oldHash(day(3), -1.6, "ticket", "Metro") + "#2")
      && !m2.old_ids?.includes(oldHash(day(3), -1.6, "ticket", "Metro")), { m1, m2 });
    check("ids are unique and no payment lists its own id as an old one", new Set(full.rows.map((r) => r.external_id)).size === 4 && full.rows.every((r) => !r.old_ids?.includes(r.external_id)), full.rows.map((r) => r.external_id));

    // The same list a day later: other transaction_ids, another order, texts with other spacing, an incremental read.
    const again = await sync([{ last_booked: day(3) }], list(...[...payments].reverse().map((t, i) => ({ ...t, transaction_id: `u-${i}`, remittance_information: [` ${(t.remittance_information as string[])[0]}  `] }))));
    const ids = (rows: SyncTransaction[]) => rows.map((r) => r.external_id).sort().join();
    check("the same payments keep their ids when the bank changes transaction_id and the order", ids(again.rows) === ids(full.rows), { first: ids(full.rows), again: ids(again.rows) });
    check("a normal read starts 5 days before the newest booked payment", asked.find((x) => x.what === "transactions")?.q.get("date_from") === day(8) && again.accounts[0].complete_from === day(8) && again.accounts[0].sync_version === 2, again.accounts[0]);
    check("…and leaves out what only 0.1.2 used", again.rows.every((r) => !r.old_ids?.some((id) => /^(u-|REF|h-)/.test(id))), again.rows.map((r) => r.old_ids));
  }

  // --- References banks repeat although they shouldn't ------------------------------------------------------------
  {
    const id = async (...rows: Tx[]) => Object.fromEntries((await read(rows)).map((r) => [r.description, r.external_id]));
    const rent = (back: number) => tx("500.00", { entry_reference: "STANDING-ORDER-7", booking_date: day(back), ...text(`rent ${back}`) });
    const nov = await id(rent(40)), dec = await id(rent(10));
    check("one reference for every month's rent: two payments, also when they come in different reads", nov["rent 40"] !== dec["rent 10"], { nov, dec });
    const both = await id(rent(40), rent(10));
    check("…with the same ids when both are in one list", both["rent 40"] === nov["rent 40"] && both["rent 10"] === dec["rent 10"], { both, nov, dec });
    const fee = [tx("100.00", { entry_reference: "FT24123ABCDEF", ...text("transfer") }), tx("0.50", { entry_reference: "FT24123ABCDEF", ...text("fee") })];
    const f1 = await id(...fee), f2 = await id(...[...fee].reverse());
    check("a payment and its fee under one reference: two ids, whatever the order", f1.transfer !== f1.fee && f1.transfer === f2.transfer && f1.fee === f2.fee, { f1, f2 });
    const same = [tx("5.00", { entry_reference: "SAME-REFERENCE", ...text("cafe") }), tx("5.00", { entry_reference: "SAME-REFERENCE", ...text("bakery") })];
    const s1 = await id(...same), s2 = await id(...[...same].reverse());
    check("the same reference, day and amount but another text: two ids, whatever the order", s1.cafe !== s1.bakery && s1.cafe === s2.cafe && s1.bakery === s2.bakery, { s1, s2 });
    const back = [tx("20.00", { entry_reference: "REVERSED-1", ...text("order") }), tx("20.00", { entry_reference: "REVERSED-1", credit_debit_indicator: "CRDT", ...text("order") })];
    const rows = await read(back);
    check("a payment and its reversal under one reference stay two rows", rows.length === 2 && rows[0].external_id !== rows[1].external_id && rows.map((r) => r.amount).sort().join() === "-20,20", rows);
    for (const ref of ["0", "NOTPROVIDED", "not provided", "N/A", "-", "  "]) {
      const r = await read([tx("1.00", { entry_reference: ref, ...text("one") }), tx("1.00", { entry_reference: ref, ...text("two") })]);
      check(`"${ref}" is no reference`, r.length === 2 && r[0].external_id !== r[1].external_id && !r[0].old_ids?.includes(ref), r);
    }
    const old = (await sync([{ needs_full_read: true }], list(rent(40), rent(10), ...fee))).rows;
    check("a repeated reference is never given as an old id: it says nothing about which payment is meant", old.every((r) => !r.old_ids?.some((x) => /^(STANDING|FT24123)/.test(x))), old.map((r) => r.old_ids));
  }

  // --- Leva: since 2026 banks list their old payments in euros ----------------------------------------------------
  {
    const paid = (leva: string, euros: string, o: Tx) => (currency: "BGN" | "EUR") => tx("", { ...o, transaction_amount: { amount: currency === "BGN" ? leva : euros, currency } });
    const payments = [paid("195.58", "100.00", { entry_reference: "REF-0000077", ...text("rent") }), paid("1.00", "0.51", text("ticket")), paid("0.99", "0.51", text("ticket")),
      paid("-39.12", "-20.00", { credit_debit_indicator: undefined, ...text("gym") }), paid("1955.83", "1000.00", { status: "PDNG", ...text("deposit") })];
    const leva = await read(payments.map((p) => p("BGN"))), euros = await read(payments.map((p) => p("EUR")));
    const ids = (rows: SyncTransaction[]) => rows.map((x) => x.external_id).join();
    check("a payment in leva keeps its id when the bank lists it in euros", new Set(leva.map((x) => x.external_id)).size === 5 && ids(leva) === ids(euros), { leva: ids(leva), euros: ids(euros) });
    check("…and is passed on as the bank gave it", leva[0].amount === -195.58 && leva[0].currency === "BGN", leva[0]);
  }

  // --- The same entry twice, pending payments ---------------------------------------------------------------------
  {
    const p = tx("30.00", { entry_reference: "REF-0000030", ...text("shoes") });
    const pages = (first: Tx[], second: Tx[]): Bank => ({ transactions: (_u, q) => json(q.get("continuation_key") ? { transactions: second, continuation_key: null } : { transactions: first, continuation_key: "k2" }) });
    let r = await sync([{}], pages([p], [p, tx("1.00", { ...text("next") })]));
    check("an entry the next page repeats is one payment", r.rows.map(label).join() === "shoes: -30,next: -1", r.rows.map(label));
    r = await sync([{}], pages([tx("1.60", text("ticket"))], [tx("1.60", text("ticket"))]));
    check("two equal payments without any reference stay two", r.rows.length === 2 && r.rows[0].external_id !== r.rows[1].external_id, r.rows);
    const pending = tx("50.00", { status: "PDNG", entry_reference: "REF-0000050", booking_date: null, value_date: day(2), ...text("hotel") });
    const booked = tx("48.20", { status: "BOOK", entry_reference: "REF-0000050", booking_date: day(0), ...text("HOTEL SOFIA") });
    const [before] = await read([pending]), [after] = await read([booked]);
    check("a pending payment that books later, with another day and amount, names the id it had", before.is_pending === true && !after.is_pending && !!after.old_ids?.includes(before.external_id), { before, after });
    const twin = await read([{ ...pending, transaction_amount: booked.transaction_amount }, booked]);
    check("pending and booked version in one list: the booked one", twin.length === 1 && !twin[0].is_pending, twin);
    const [open] = await read([tx("9.00", { status: "PDNG", ...text("cinema") })]), [closed] = await read([tx("9.00", { entry_reference: "REF-0000009", ...text("cinema") })]);
    check("a pending payment without a reference is found again by its content", !!closed.old_ids?.includes(open.external_id), { open, closed });
  }

  // --- All pages, and never "complete" when it isn't ----------------------------------------------------------------
  {
    const paged = (n: number): Bank => ({ transactions: (_u, q) => {
      const i = Number(q.get("continuation_key") ?? 0);
      return json({ transactions: i === 3 ? [] : [tx("1.00", { entry_reference: `REF-PAGE-${i}`, booking_date: day(i % 80), ...text(`p${i}`) })], continuation_key: i + 1 < n ? String(i + 1) : null });
    } });
    let r = await sync([{}], paged(45));
    check("45 pages, one of them empty: all read", r.rows.length === 44 && r.accounts[0].complete_from === day(89) && r.result.ok, { n: r.rows.length, result: r.result });
    check("…each page asks with the same start day", asked.filter((x) => x.what === "transactions").every((x) => x.q.get("date_from") === day(89)), asked.map((x) => x.q.toString()));
    let n = 0;
    r = await sync([{ name: "Current" }], { transactions: () => json({ transactions: [tx("1.00", { entry_reference: `REF-LOOP-${n++}`, ...text(`loop ${n}`) })], continuation_key: "same" }) });
    check("a bank that keeps giving the same page key: what was read is stored, never called complete", r.rows.length === 2 && !("complete_from" in r.accounts[0]) && r.accounts[0].sync_version !== 2, r.accounts[0]);
    check("…and the user is told", !r.result.ok && r.result.error === "eb_history_incomplete:Current …5501" && r.error?.error === "eb_history_incomplete:Current …5501", { result: r.result, error: r.error });
    n = 0;
    r = await sync([{}], { transactions: () => json(n++ ? { transactions: [tx("2.00", text("later"))], continuation_key: null } : { transactions: [], continuation_key: "wait" }) });
    check("an empty page with a key means: ask again", r.rows.length === 1 && r.accounts[0].complete_from === day(89), r.accounts[0]);
    r = await sync([{ last_booked: day(3) }], { transactions: (_u, q) => q.get("continuation_key") ? ebError(500, "ASPSP_ERROR") : json({ transactions: [tx("1.00")], continuation_key: "k" }) });
    check("a page that fails: no half list, the balance stays, the next sync reads from the same day", r.accounts.length === 1 && !("transactions" in r.accounts[0]) && r.accounts[0].balance?.amount === 100 && !("sync_version" in r.accounts[0]) && !r.result.ok, r.accounts);
  }

  // --- How far back ----------------------------------------------------------------------------------------------
  {
    const from = async (a: Partial<Acc>) => { await sync([a], list()); return asked.find((x) => x.what === "transactions")?.q.get("date_from"); };
    check("a quiet account: never further back than banks allow", await from({ last_booked: day(300) }) === day(89), day(300));
    check("a booking day in the future doesn't move the start past today", await from({ last_booked: day(-30) }) === day(5), day(-30));
    check("a new account: all of it", await from({ last_booked: null }) === day(89), null);
    const short: Bank = { transactions: (_u, q) => q.get("strategy") === "longest"
      ? json({ transactions: [tx("1.00", { booking_date: day(20), ...text("oldest") }), tx("1.00", { booking_date: day(2), ...text("newest") })], continuation_key: null })
      : ebError(422, "WRONG_TRANSACTIONS_PERIOD") };
    const r = await sync([{ needs_full_read: true }], short);
    check("a bank with a shorter history: as much as it has, complete from its first payment on", r.rows.length === 2 && r.accounts[0].complete_from === day(20) && r.accounts[0].sync_version === 2 && r.result.ok, { a: r.accounts[0], result: r.result });
  }

  // --- One account's trouble doesn't cost the others ------------------------------------------------------------------
  {
    const three = [{ name: "One" }, { name: "Two" }, { name: "Three" }];
    let r = await sync(three, {
      balances: (uid) => uid === "a2" ? ebError(429, "ASPSP_RATE_LIMIT_EXCEEDED") : json({ balances: [bal("100.00")] }),
      transactions: (uid) => uid === "a2" ? ebError(429, "ASPSP_RATE_LIMIT_EXCEEDED") : json({ transactions: [tx("1.00", text(uid))], continuation_key: null }),
    });
    check("the bank's limit at the second account: the first is stored, the third not asked", r.accounts.map((a) => a.name).join() === "One" && r.rows.length === 1 && !asked.some((x) => x.uid === "a3"), { accounts: r.accounts, asked: asked.map((x) => x.uid) });
    check("…then the limit is noted, after the data", r.calls.map((c) => c.method).join() === "sync.store,sync.error" && r.error?.error === "eb_bank_rate_limited" && r.error.retry_after_hours === 6 && r.result.error === "eb_bank_rate_limited", r.calls.map((c) => c.method));
    r = await sync([{}], { transactions: () => ebError(429, "ASPSP_RATE_LIMIT_EXCEEDED") });
    check("the limit at the transactions only: the balance is stored", r.accounts[0]?.balance?.amount === 100 && !("transactions" in r.accounts[0]) && r.error?.error === "eb_bank_rate_limited", r.calls);
    r = await sync([{}], { balances: () => ebError(429, "ASPSP_RATE_LIMIT_EXCEEDED"), transactions: () => ebError(429, "ASPSP_RATE_LIMIT_EXCEEDED") });
    check("the limit at the first account: nothing to store, the limit is noted", !r.batch && r.error?.retry_after_hours === 6, r.calls);
    r = await sync(three, { transactions: (uid) => uid === "a1" ? ebError(500, "ASPSP_ERROR") : json({ transactions: [tx("1.00", text(uid))], continuation_key: null }) });
    check("one account's transactions fail: its balance and the other accounts are stored", r.accounts.map((a) => `${a.name}:${a.balance?.amount}:${a.transactions?.length ?? "-"}`).join() === "One:100:-,Two:100:1,Three:100:1" && !r.result.ok, r.accounts);
    r = await sync([{}], { balances: () => ebError(500, "ASPSP_ERROR"), transactions: () => json({ transactions: [tx("1.00")], continuation_key: null }) });
    check("the balance fails: the transactions are stored", r.rows.length === 1 && !r.accounts[0].balance && !r.result.ok, r.accounts);
    r = await sync(three, { transactions: (uid) => uid === "a2" ? ebError(404, "EXPIRED_SESSION") : json({ transactions: [], continuation_key: null }) });
    check("the consent ends in between: what was read is stored, then it is marked expired", r.accounts.map((a) => a.name).join() === "One,Two" && r.error?.expired === true && r.calls.at(-1)?.method === "sync.error", r.calls);
  }

  // --- What the card and the notification say ---------------------------------------------------------------------------
  {
    const three = [{ name: "One" }, { name: "Two" }, { name: "Three" }];
    const second = (answer: () => Response): Bank => ({ transactions: (uid) => uid === "a2" ? answer() : json({ transactions: [], continuation_key: null }) });
    let r = await sync([{}], odd);
    check("an answer the app doesn't understand: a text for the user", r.error?.error === "service_bad_answer:TestBank" && r.result.error === r.error.error, r.error);
    check("…and the reason in the log", /TypeError.*null[\s\S]*at /.test(r.logged), r.logged);
    r = await sync(three, second(() => new Response("<html>busy</html>", { status: 200 })));
    check("one of several accounts can't be read: a text with its name", r.error?.error === "sync_incomplete:Two" && r.accounts.length === 3, r.error);
    check("…the reason is in the log", r.logged.includes("service_bad_answer:Enable Banking"), r.logged);
    r = await sync(three, second(() => json({ transactions: [null], continuation_key: null })));
    check("…also when the app doesn't understand it", r.error?.error === "sync_incomplete:Two" && r.logged.includes("TypeError"), [r.error, r.logged]);
    r = await sync(three, second(() => ebError(500, "ASPSP_ERROR")));
    check("…the bank's own words stay", r.error?.error === "Two: Enable Banking: bank says ASPSP_ERROR", r.error);
    r = await sync([], {});
    check("codes stay codes", r.error?.error === "eb_no_accounts" && !r.logged, r);
  }

  // --- Balances and names -------------------------------------------------------------------------------------------
  {
    let r = await sync([{}], { balances: () => json({ balances: [bal("900.00", "USD"), bal("100.00", "EUR", "CLBD")] }) });
    check("several currencies on one account: the balance in the account's own", r.accounts[0].balance?.amount === 100 && r.accounts[0].currency === "EUR", r.accounts[0]);
    r = await sync([{ currency: "XXX" }], { balances: () => json({ balances: [bal("900.00", "USD"), bal("100.00", "EUR")] }) });
    check("…and euro when the bank names no currency", r.accounts[0].balance?.amount === 100 && r.accounts[0].currency === "EUR", r.accounts[0]);
    r = await sync([{ name: IBAN }], { transactions: () => ebError(500, "ASPSP_ERROR") });
    check("a full IBAN stored as a name isn't sent or shown again", !JSON.stringify([r.calls, r.result]).includes(IBAN), r.calls);
  }

  // --- Together with the database: connect, then sync again and again ------------------------------------------------
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-bank-test-"));
    const db = await openDb({ schema: SCHEMA });
    const keys = createKeyStore(path.join(tmp, "connections.json"), undefined, REDIRECT_URL);
    const connections = createConnections({ db, keys });
    await connections.setBankApp(env.ENABLE_BANKING_APP_ID, privateKey, "BG");
    let n = 0;
    const rows: Tx[] = [
      tx("50.00", { ...text("shoes"), credit_debit_indicator: undefined, debtor_account: { iban: IBAN }, creditor_account: { iban: OTHER } }),
      tx("20.00", { ...text("books"), entry_reference: "REF-0000020" }),
      tx("500.00", { ...text("rent"), entry_reference: "0" }),
    ];
    bank = {
      accounts: [{ uid: "acc-1", currency: "EUR", account_id: { iban: IBAN } }, { uid: "acc-2", name: `Savings ${IBAN.replace(/(.{4})/g, "$1 ").trim()}`, currency: "XXX", account_id: { iban: "BG12UBBS88882000007777" } }],
      // The transaction_id changes with every listing, as Enable Banking says it may.
      transactions: (uid, q) => json({ transactions: uid === "acc-1" ? rows.filter((t) => String(t.booking_date) >= (q.get("date_from") ?? "")).map((t) => ({ ...t, transaction_id: `t${++n}` })) : [], continuation_key: null }),
    };
    await connections.connectBank("TestBank", "BG", "bg");
    const first = await connections.finishBank(`${REDIRECT_URL}?code=abc&state=${state}`);
    check("connect works", first.ok, first);
    const good = bank.accounts;
    bank.accounts = undefined;
    await connections.connectBank("TestBank", "BG", "bg");
    const refused = await connections.finishBank(`${REDIRECT_URL}?code=abc&state=${state}`);
    check("connecting: an answer the app doesn't understand gets a text too", !refused.ok && refused.error === "bank_connect_failed", refused);
    bank.accounts = good;
    const names = (await db.all<{ name: string }>("SELECT name FROM accounts WHERE kind = 'bank' ORDER BY id")).map((a) => a.name);
    check("no full IBAN as an account name: country and last 4", names.join() === "BG…5501,Savings BG…5501", names);
    rows.unshift(tx("7.00", { ...text("bakery"), entry_reference: "0", booking_date: day(0) }));
    for (let i = 0; i < 3; i++) await connections.sync("enable_banking", null, false);
    const stored = (await db.all<{ d: string; a: number }>("SELECT description AS d, amount::float AS a FROM transactions ORDER BY booked_at, id")).map((r) => `${r.d} ${r.a}`).sort().join(", ");
    check("four payments stay four after four reads, each with its own amount and sign", stored === "bakery -7, books -20, rent -500, shoes -50", stored);

    Object.assign(bank, odd);
    await connections.sync("enable_banking", null, false);
    await db.finance("settings.set", { key: "language", value: "en" });
    await db.all("SELECT set_config('app.user_id', '1', false), api.job_alerts()");
    const said = await db.one<{ body: string }>("SELECT body FROM notifications WHERE kind = 'sync_error' ORDER BY id DESC LIMIT 1");
    check("the notification says it in words", said?.body === "TestBank sent an answer KontoMate can’t read. Try again later.", said);
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} finally {
  globalThis.fetch = realFetch;
}
done();
