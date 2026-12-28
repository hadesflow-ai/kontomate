// What a bank sync stores: one row per payment, whatever the bank does with its ids, and the user's work on it stays.
import { asAdmin, file, row, setNow } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const cat = (kind, n = 0) => cats.filter((c) => c.kind === kind)[n].id;
const FULL = { complete_from: "2026-09-22", sync_version: 2 };

/** A payment as the server sends it. old: ids 0.1.2 may have stored it under. */
const tx = (external_id, booked_at, amount, description, more = {}) => ({ external_id, booked_at, amount, currency: "EUR", description, direction_known: true, ...more });
/** Stores a batch for one bank account; every test uses its own account (one consent each). */
const store = (name, transactions, more = {}) => db.internal("sync.store", {
  provider: "enable_banking", connection: { external_id: `consent-${name}`, name: `Bank ${name}`, institution: `Bank ${name}`, country: "BG" },
  accounts: [{ external_id: `uid-${name}`, name, kind: "bank", currency: "EUR", transactions, ...more }],
});
const idOf = async (name) => (await db.one("SELECT id FROM accounts WHERE external_id = $1", [`uid-${name}`])).id;
/** An account with rows as 0.1.2 stored them: only an id, the bank's values and no version. */
async function old(name, rows) {
  await store(name, []);
  const acc = await idOf(name);
  const ids = [];
  for (const [ext, day, amount, description, more = {}] of rows) {
    ids.push((await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, is_pending, created_at)
      VALUES ($1, $2, $3, $4, 'EUR', $5, $6, $7, now() - interval '1 day') RETURNING id`,
    [acc, ext, day, amount, description, more.counterparty ?? null, more.is_pending ?? false])).id);
  }
  return ids;
}
const rowsOf = async (name) => (await db.all(`SELECT t.id, t.external_id AS ext, t.booked_at::text AS day, t.amount::float8 AS amount, t.description AS text, t.note, t.category_id AS cat,
    t.category_source AS src, t.transfer_peer_id AS peer, t.is_pending AS pending, t.direction_unknown AS unknown
  FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.external_id = $1 ORDER BY t.booked_at, t.amount, t.description, t.id`, [`uid-${name}`]));
const short = async (name) => (await rowsOf(name)).map((r) => `${r.day.slice(5)} ${r.amount} ${r.text}`);
const session = async (name) => (await db.internal("connections.bank_sessions")).items.find((s) => s.session_id === `consent-${name}`)?.accounts[0];

// The same list again and again: nothing changes, the user's category and note stay.
{
  const list = [tx("r1", "2026-12-10", -45.2, "LIDL SOFIA"), tx("r2", "2026-12-12", 2000, "SALARY"), tx("r3", "2026-12-12", -1.6, "METRO"), tx("r3#2", "2026-12-12", -1.6, "METRO")];
  await store("steady", list, FULL);
  const [lidl] = (await rowsOf("steady")).filter((r) => r.text === "LIDL SOFIA");
  await db.finance("transactions.set_category", { id: lidl.id, category_id: cat("expense", 3), note: "For the party" });
  const before = await rowsOf("steady");
  await store("steady", list, FULL);
  await store("steady", [...list].reverse());
  check("reading the same list again changes nothing", await rowsOf("steady"), before);
  check("two equal payments on one day stay two", before.filter((r) => r.text === "METRO").length, 2);
  await store("steady", [tx("r1", "2026-12-10", -45.2, "LIDL SOFIA 12"), tx("r9", "2026-12-13", -12.345678, "FX FEE")]);
  await store("steady", [tx("r9b", "2026-12-13", -12.345678, "FX FEE")]);
  const after = await rowsOf("steady");
  check("a reworded payment keeps the user's work", after.filter((r) => r.id === lidl.id).map((r) => [r.text, r.note, r.src]), [["LIDL SOFIA 12", "For the party", "user"]]);
  check("an amount with more decimals than stored is still the same payment", after.filter((r) => r.text === "FX FEE").length, 1);
  check("what the bank no longer lists stays", after.length, 5);
}

// A bank that changes its transaction_id at every read: 0.1.2 stored every payment once per sync.
{
  const pay = [["2026-12-01", -45.2, "LIDL SOFIA"], ["2026-12-02", -1.6, "METRO"], ["2026-12-02", -1.6, "METRO"], ["2026-12-03", -300, "TO SAVINGS"], ["2026-12-04", -60, "SHELL FUEL"]];
  const copies = [1, 2, 3, 4].flatMap((sync) => pay.map(([day, amount, text], n) => [`read${sync}-${n}`, day, amount, text]));
  const ids = await old("moving", copies);
  const copy = (sync, n) => ids[(sync - 1) * pay.length + n];
  const [saved] = await old("savings", [["in", "2026-12-04", 300, "FROM CURRENT"]]);
  await db.finance("transactions.set_category", { id: copy(2, 0), category_id: cat("expense", 2) });
  await db.finance("transactions.set_category", { id: copy(3, 0), category_id: null, note: "Shared with Ana" });
  await db.finance("transfers.link", { out_id: copy(4, 3), in_id: saved });
  const car = (await db.finance("vehicles.upsert", { name: "Car" })).item.id;
  await db.one("INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, transaction_id) VALUES ($1, 'fuel', '2026-12-04', 60, $2) RETURNING id", [car, copy(3, 4)]);
  await db.one("INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, transaction_id) VALUES ($1, 'fuel', '2026-12-04', 60, $2) RETURNING id", [car, copy(4, 4)]);
  check("rows from 0.1.2 ask for one full read", (await session("moving")).needs_full_read, true);

  const list = pay.map(([day, amount, text], n) => tx(`h${n}`, day, amount, text, { old_ids: [`read5-${n}`, `old-hash-${n}`] }));
  await store("moving", list);
  check("without a complete list nothing is removed", (await rowsOf("moving")).length, copies.length);
  check("and the full read is still due", (await session("moving")).needs_full_read, true);
  await store("moving", list, FULL);
  const kept = await rowsOf("moving");
  check("the complete list removes the repeats", await short("moving"),
    ["12-01 -45.2 LIDL SOFIA", "12-02 -1.6 METRO", "12-02 -1.6 METRO", "12-03 -300 TO SAVINGS", "12-04 -60 SHELL FUEL"]);
  check("the kept row has the category and the note of its copies", [kept[0].cat, kept[0].src, kept[0].note], [cat("expense", 2), "user", "Shared with Ana"]);
  const savings = (await rowsOf("savings"))[0];
  check("and the transfer link, on both sides", [kept[3].peer, savings.peer, savings.src], [savings.id, kept[3].id, "user"]);
  check("and one car cost", await db.all("SELECT transaction_id AS id, amount::float8 AS amount FROM vehicle_costs"), [{ id: kept[4].id, amount: 60 }]);
  check("the full read is done", (await session("moving")).needs_full_read, false);
  await store("moving", list.map((t) => ({ ...t, old_ids: [`later-${t.external_id}`] })), FULL);
  check("the next reads change nothing", await rowsOf("moving"), kept);
}

// A bank that gives no usable sign: 0.1.2 stored every payment as money in.
{
  const [shop, mine, refund, own] = await old("signs", [["t1", "2026-12-05", 20, "LIDL", { counterparty: "IVAN PETROV" }], ["t2", "2026-12-06", 35, "BOOKS", { counterparty: "IVAN PETROV" }],
    ["t3", "2026-12-07", 50, "ZARA"], ["t4", "2026-12-07", 50, "ZARA"]]);
  await db.one("UPDATE transactions SET category_id = $2, category_source = 'ai' WHERE id = $1 RETURNING id", [shop, cat("income")]);
  await db.finance("transactions.set_category", { id: mine, category_id: cat("expense", 1) });
  await store("signs", [tx("e1", "2026-12-05", -20, "LIDL", { old_ids: ["t1"], counterparty: "LIDL BG" }), tx("e2", "2026-12-06", -35, "BOOKS", { old_ids: ["other"], counterparty: "ORANGE" }),
    tx("e3", "2026-12-07", -50, "ZARA", { old_ids: ["other3"] }), tx("e4", "2026-12-07", 50, "ZARA", { old_ids: ["other4"] })], FULL);
  const now = await rowsOf("signs");
  check("the full read corrects the signs, a purchase and its refund stay two", await short("signs"), ["12-05 -20 LIDL", "12-06 -35 BOOKS", "12-07 -50 ZARA", "12-07 50 ZARA"]);
  check("no row was added", now.map((r) => r.id).sort((a, b) => a - b), [shop, mine, refund, own]);
  check("a category picked for the wrong sign is asked for again, the user's own stays", [now[0].src, now[1].cat], [null, cat("expense", 1)]);

  await store("asks", [tx("q1", "2026-12-08", 80, "PAYMENT 77", { direction_known: false })], FULL);
  check("a row whose direction the bank didn't say is marked", (await rowsOf("asks")).map((r) => [r.amount, r.unknown]), [[80, true]]);
  await store("asks", [tx("q1", "2026-12-08", -80, "PAYMENT 77")], FULL);
  check("until the bank says it", (await rowsOf("asks")).map((r) => [r.amount, r.unknown]), [[-80, false]]);
}

// A bank that repeats one reference ("0") for different payments.
{
  const [rent] = await old("zero", [["0", "2026-12-01", -500, "RENT"], ["0#2", "2026-12-02", -7, "BAKERY"]]);
  await db.finance("transactions.set_category", { id: rent, category_id: null, note: "December" });
  await store("zero", [tx("h7", "2026-12-15", -7, "PHARMACY", { old_ids: ["0"] }), tx("h2", "2026-12-02", -7, "BAKERY", { old_ids: ["0#2"] }),
    tx("h1", "2026-12-01", -500, "RENT", { old_ids: ["0#3"] })], FULL);
  check("a new payment never takes the place of another one", await short("zero"), ["12-01 -500 RENT", "12-02 -7 BAKERY", "12-15 -7 PHARMACY"]);
  check("and the rent keeps its note", (await rowsOf("zero"))[0].note, "December");

  await store("repeats", [tx("0", "2026-12-10", -1.6, "METRO")], FULL);
  await store("repeats", [tx("0", "2026-12-12", -1.6, "METRO"), tx("0", "2026-12-13", -20, "LIDL")], { complete_from: "2026-12-11", sync_version: 2 });
  const three = ["12-10 -1.6 METRO", "12-12 -1.6 METRO", "12-13 -20 LIDL"];
  check("the same reference on different payments stores each of them", await short("repeats"), three);
  const before = await rowsOf("repeats");
  await store("repeats", [tx("0", "2026-12-13", -20, "LIDL"), tx("0", "2026-12-12", -1.6, "METRO"), tx("0", "2026-12-10", -1.6, "METRO")], FULL);
  check("also in another order", (await rowsOf("repeats")).map((r) => r.id), before.map((r) => r.id));
}

// Pending payments: a new id, day or text when they book.
{
  await store("pending", [tx("p1", "2026-12-18", -30, "CARD PAYMENT IKEA", { is_pending: true }), tx("p2", "2026-12-18", -9, "TAXI", { is_pending: true }), tx("p3", "2026-12-18", -44, "HOLD HOTEL", { is_pending: true })], FULL);
  const [hotel, ikea] = await rowsOf("pending");
  await db.finance("transactions.set_category", { id: ikea.id, category_id: cat("expense", 1), note: "Shelf" });
  await store("pending", [tx("b1", "2026-12-20", -30, "IKEA SOFIA"), tx("p2", "2026-12-19", -9.5, "TAXI")], { complete_from: "2026-12-14", sync_version: 2 });
  const now = await rowsOf("pending");
  check("a pending payment that books stays one row with the user's work", now.map((r) => [r.day, r.amount, r.text, r.note, r.pending]),
    [["2026-12-19", -9.5, "TAXI", null, false], ["2026-12-20", -30, "IKEA SOFIA", "Shelf", false]]);
  check("and one the bank dropped goes", now.some((r) => r.id === hotel.id), false);
}

// The next read starts from the bank's own last day, not from rows of a statement or a mistyped day.
{
  await store("last", [tx("l1", "2026-12-11", -5, "A")], FULL);
  const acc = await idOf("last");
  await db.one(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description) VALUES ($1, 'merged-9', '2026-12-19', -8, 'EUR', 'B') RETURNING id`, [acc]);
  check("rows that came from a statement don't move the start of the next read", (await session("last")).last_booked, "2026-12-11");
  await store("last", [tx("l2", "2026-12-19", -8, "B SHOP"), tx("l3", "2026-12-20", -8, "B SHOP")], { complete_from: "2026-12-06", sync_version: 2 });
  check("the bank's version of a statement row takes its place", await short("last"), ["12-11 -5 A", "12-19 -8 B SHOP", "12-20 -8 B SHOP"]);
}

// A bank connected again: the account goes on under the new consent, never under another bank's or another currency's.
{
  const consent = (session, institution, accounts) => db.internal("sync.store", { provider: "enable_banking", accounts,
    connection: { external_id: session, name: institution, institution, country: "BG" } });
  const LT = "LT121000011101001000";
  await db.pg.query("SELECT 1");
  await asAdmin(db, () => db.pg.query("INSERT INTO fx_rates (currency, per_eur) VALUES ('USD', 1.17) ON CONFLICT (currency) DO UPDATE SET per_eur = EXCLUDED.per_eur"));
  await consent("rev-1", "Revolut", [{ external_id: "e1", name: "Main", currency: "EUR", iban: LT, balance: { amount: 1000, currency: "EUR" }, transactions: [tx("x1", "2026-12-02", -10, "TEA")] },
    { external_id: "u1", name: "Main", currency: "USD", iban: LT, balance: { amount: 3000, currency: "USD" }, transactions: [{ ...tx("x2", "2026-12-03", -305.24, "HOTEL"), currency: "USD" }] }]);
  await consent("rev-2", "Revolut", [{ external_id: "u2", name: "Main", currency: "USD", iban: LT }, { external_id: "e2", name: "Main", currency: "EUR", iban: LT }]);
  const now = await db.all(`SELECT a.external_id AS uid, a.currency, t.description AS text FROM accounts a JOIN transactions t ON t.account_id = a.id WHERE a.external_id IN ('e1', 'u1', 'e2', 'u2') ORDER BY 1`);
  check("one IBAN with two currencies: each account keeps its own history", now, [{ uid: "e2", currency: "EUR", text: "TEA" }, { uid: "u2", currency: "USD", text: "HOTEL" }]);

  await consent("ubb-1", "UBB", [{ external_id: "ubb", name: "Current", currency: "EUR", iban: "BG80UBBS88881000005501", transactions: [tx("y1", "2026-12-02", -10, "TEA")] }]);
  await consent("dsk-1", "DSK Bank", [{ external_id: "dsk", name: "Current", currency: "EUR", iban: "BG11STSA93000000005501", transactions: [tx("y2", "2026-12-02", -11, "TEA")] }]);
  check("another bank's account with the same last digits is another account",
    (await db.one("SELECT count(*)::int AS n FROM accounts WHERE external_id IN ('ubb', 'dsk')")).n, 2);
}

// The ids the app makes: e- (the bank's reference, day and amount), c- (the whole content, "#2" for an equal one) and
// p- (a pending payment's reference). A payment changes between them; its content id always comes along.
{
  const e = (n, day, amount, text, more = {}) => tx(`e-${n}`, day, amount, text, { old_ids: [`c-${n}`], ...more });
  await store("ids", [tx("p-1", "2026-12-14", -30, "HOLD KAUFLAND", { is_pending: true, old_ids: ["c-hold"] }),
    tx("c-2", "2026-12-13", -8, "BAKERY", { old_ids: [] }), tx("c-2#2", "2026-12-13", -8, "BAKERY", { old_ids: [] }), e(3, "2026-12-13", -99, "IKEA")], FULL);
  const first = await rowsOf("ids");
  await db.finance("transactions.set_category", { id: first.find((r) => r.pending).id, category_id: cat("expense", 4), note: "Dinner" });
  await db.finance("transactions.set_category", { id: first.find((r) => r.text === "IKEA").id, category_id: cat("expense", 5) });
  // The hold books two days later for a little more, IKEA's reference turns out to be repeated, the bakery gets references.
  await store("ids", [e(1, "2026-12-16", -31.5, "KAUFLAND 77 SOFIA", { old_ids: ["c-1", "p-1"] }), e("2a", "2026-12-13", -8, "BAKERY", { old_ids: ["c-2"] }),
    e("2b", "2026-12-13", -8, "BAKERY", { old_ids: ["c-2#2"] }), tx("c-3", "2026-12-13", -99, "IKEA", { old_ids: [] })], { complete_from: "2026-12-08", sync_version: 2 });
  const rows = await rowsOf("ids");
  check("ids may change their kind: one row per payment", rows.map((r) => [r.ext, r.day, r.amount]),
    [["c-3", "2026-12-13", -99], ["e-2a", "2026-12-13", -8], ["e-2b", "2026-12-13", -8], ["e-1", "2026-12-16", -31.5]]);
  check("a hold that books keeps the user's work", rows.filter((r) => r.ext === "e-1").map((r) => [r.note, r.src, r.pending]), [["Dinner", "user", false]]);
  check("so does a payment whose id changed", rows.find((r) => r.ext === "c-3").cat, cat("expense", 5));
  check("a list read to its end asks for no full read", (await session("ids")).needs_full_read, false);
  await store("ids", [tx("c-3", "2026-12-13", -99, "IKEA")], { sync_version: 1 });
  check("a list that was cut short does", [(await session("ids")).needs_full_read, (await rowsOf("ids")).length], [true, 4]);
}

// Copies 0.1.2 made of a payment the bank has reworded since.
{
  await old("reworded", [["a1", "2026-12-03", -1.6, "METRO"], ["a2", "2026-12-03", -1.6, "METRO"], ["b1", "2026-12-03", -1.6, "KIOSK"]]);
  await store("reworded", [tx("e-1", "2026-12-03", -1.6, "METRO SOFIA BG", { old_ids: ["c-1"] })], FULL);
  check("copies of a reworded payment go, another payment stays", await short("reworded"), ["12-03 -1.6 KIOSK", "12-03 -1.6 METRO SOFIA BG"]);
}

// A payment missing from a complete list and an equal one some days later: moved by the bank, unless the list just
// doesn't reach back that far (some banks give 30 days whatever is asked for).
{
  await store("short", [tx("e-1", "2026-11-18", -1.6, "METRO"), tx("e-2", "2026-11-19", -1.6, "METRO"), tx("e-3", "2026-11-22", -9, "TEA")], { complete_from: "2026-11-01", sync_version: 2 });
  await store("short", [tx("e-3", "2026-11-22", -9, "TEA"), tx("e-4", "2026-11-23", -1.6, "METRO")], { complete_from: "2026-11-17", sync_version: 2 });
  check("payments before the list's first day stay", await short("short"), ["11-18 -1.6 METRO", "11-19 -1.6 METRO", "11-22 -9 TEA", "11-23 -1.6 METRO"]);
  await store("moved", [tx("e-1", "2026-12-10", -700, "RENT")], FULL);
  await store("moved", [tx("e-2", "2026-12-11", -700, "RENT")], { complete_from: "2026-12-05", sync_version: 2 });
  check("a payment the bank moved by a day is one", await short("moved"), ["12-11 -700 RENT"]);
}

finish("bank-sync");
