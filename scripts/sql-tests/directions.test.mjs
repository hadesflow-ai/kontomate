// A bank that doesn't say whether money came in or went out, next to a statement that does, and amounts the user
// corrected: one payment stays one row, whichever of them comes first.
import { file, row, setNow } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const cat = (kind, n = 0) => cats.filter((c) => c.kind === kind)[n].id;
const FULL = { complete_from: "2026-09-22", sync_version: 2 };

/** A payment as the server sends it; unsure: the bank gave no direction, so the amount is positive. */
const tx = (external_id, booked_at, amount, description, more = {}) => ({ external_id, booked_at, amount, currency: "EUR", description, direction_known: true, ...more });
const unsure = (external_id, booked_at, amount, description, more = {}) => tx(external_id, booked_at, amount, description, { direction_known: false, ...more });
let banks = 0;
/** A new bank account whose statement can be merged into it: { id, sync, statement, merge, rows, short }. */
async function bank() {
  const n = (banks += 1), iban = `BG80UBBS888810000${String(5500 + n)}`;
  const sync = (transactions, more = FULL) => db.internal("sync.store", {
    provider: "enable_banking", connection: { external_id: `consent-${n}`, name: `Bank ${n}`, institution: `Bank ${n}` },
    accounts: [{ external_id: `uid-${n}`, name: `Current ${n}`, kind: "bank", currency: "EUR", iban, balance: { amount: 1000, currency: "EUR" }, ...(transactions && { transactions, ...more }) }],
  });
  await sync(null);
  const { id } = await db.one("SELECT id FROM accounts WHERE external_id = $1", [`uid-${n}`]);
  let files = 0;
  const statement = async (rows, into) => (await db.finance("transactions.import", { ...(into ? { account_id: into } : { new_account: { bank: `Bank ${n}`, name: `Statement ${n}`, kind: "bank", currency: "EUR", iban } }),
    rows, files: file(`${n}-${files += 1}`) })).account_id;
  const merge = async (from) => { const r = await db.finance("accounts.merge", { from_id: from, into_id: id }); return [r.moved, r.duplicates]; };
  return { id, sync, statement, merge, rows: () => rowsOf(id), short: () => short(id) };
}
const rowsOf = (acc) => db.all(`SELECT id, to_char(booked_at, 'MM-DD') AS day, amount::float8 AS amount, description AS text, note, category_id AS cat, category_source AS src, transfer_peer_id AS peer,
  direction_unknown AS unknown, edited FROM transactions WHERE account_id = $1 ORDER BY booked_at, amount, id`, [acc]);
const short = async (acc) => (await rowsOf(acc)).map((r) => `${r.day} ${r.unknown ? "?" : ""}${r.amount} ${r.text}`);
const amounts = async (acc) => (await rowsOf(acc)).map((r) => (r.unknown ? `?${r.amount}` : r.amount));
const spent = async (acc) => (await db.finance("transactions.list", { account_id: acc, from: "2026-12-01", to: "2026-12-31" })).out_eur;

const said = [row("2026-12-02", -45.2, "Purchase POS LIDL SOFIA"), row("2026-12-05", -20, "Purchase POS SHELL"), row("2026-12-10", 2000, "SALARY ACME")];
const listed = (v = "a") => [unsure(`${v}1`, "2026-12-02", 45.2, "Покупка на ПОС, 45.20/978, LIDL 118, SOFIA"), unsure(`${v}2`, "2026-12-05", 20, "Покупка на ПОС, 20.00/978, SHELL 77, SOFIA"),
  unsure(`${v}3`, "2026-12-10", 2000, "SALARY ACME")];

// The statement first, then the bank's list.
for (const [name, more] of [["read to its end", FULL], ["cut short every time", { sync_version: 1 }]]) {
  const b = await bank();
  await b.merge(await b.statement(said));
  await b.sync(listed(), more);
  check(`a merged statement and a list ${name}: each payment once, as the statement says`, await amounts(b.id), [-45.2, -20, 2000]);
  await b.sync(listed(), more);
  await b.sync(listed("b"), more); // new ids
  check(`a list ${name}: also after the next syncs`, [await amounts(b.id), await spent(b.id)], [[-45.2, -20, 2000], 65.2]);
}

// The bank's list first, then the statement.
{
  const b = await bank();
  await b.sync([...listed(), unsure("a4", "2026-12-12", 500, "TO SAVINGS"), unsure("a5", "2026-12-15", 7, "KIOSK")]);
  const [lidl, shell] = await b.rows();
  await db.one("UPDATE transactions SET category_id = $2, category_source = 'ai' WHERE id = $1 RETURNING id", [lidl.id, cat("income")]);
  await db.finance("transactions.set_category", { id: shell.id, category_id: cat("expense", 2) });
  const from = await b.statement([...said, row("2026-12-12", -500, "TO SAVINGS")]);
  const other = await b.statement([row("2026-12-12", 500, "FROM CURRENT")], (await db.finance("accounts.add", { name: "Savings", bank: "Pot", kind: "bank", currency: "EUR" })).id);
  const [s1, , , s4] = await rowsOf(from), [pot] = await rowsOf(other);
  await db.finance("transactions.set_category", { id: s1.id, category_id: cat("expense", 1), note: "Party" });
  await db.finance("transfers.link", { out_id: s4.id, in_id: pot.id });
  check("the merge finds the payments the bank listed without a direction", await b.merge(from), [0, 4]);
  const now = await b.rows();
  check("they get the statement's, the rest is still asked", [await amounts(b.id), await spent(b.id)], [[-45.2, -20, 2000, -500, "?7"], 65.2]);
  check("what the user did stays, a category picked for the wrong direction goes", [now[0].cat, now[0].note, now[1].cat], [cat("expense", 1), "Party", cat("expense", 2)]);
  check("a linked transfer stays linked", [now[3].peer, (await rowsOf(other))[0].peer], [pot.id, now[3].id]);
  await b.sync([...listed("c"), unsure("c4", "2026-12-12", 500, "TO SAVINGS"), unsure("c5", "2026-12-15", 7, "KIOSK")]);
  check("and the next sync changes nothing", (await b.rows()).map((r) => [r.id, r.amount, r.cat, r.peer]), now.map((r) => [r.id, r.amount, r.cat, r.peer]));
}

// The user answered before the statement came.
{
  const b = await bank();
  await b.sync(listed());
  const [lidl, shell, salary] = await b.rows();
  for (const [r, amount] of [[lidl, -45.2], [shell, -20], [salary, 2000]]) await db.finance("transactions.update", { id: r.id, amount });
  check("a payment whose direction the user gave is found by the merge", await b.merge(await b.statement(said)), [0, 3]);
  await b.sync(listed());
  check("the answer stays", await amounts(b.id), [-45.2, -20, 2000]);
  await b.sync([tx("k1", "2026-12-02", -45.2, "Покупка на ПОС, 45.20/978, LIDL 118, SOFIA"), tx("k2", "2026-12-05", -20, "SHELL 77 SOFIA BG"), tx("k3", "2026-12-10", 2000, "SALARY ACME")]);
  check("also when the bank says it later, under another id", await amounts(b.id), [-45.2, -20, 2000]);

  const c = await bank();
  await c.sync([unsure("p1", "2026-12-07", 50, "ZARA"), unsure("p2", "2026-12-07", 50, "ZARA"), unsure("p3", "2026-12-08", 8, "KIOSK", { is_pending: true })]);
  const [bought, back, kiosk] = await c.rows();
  for (const [x, amount] of [[bought, -50], [back, 50], [kiosk, -8]]) await db.finance("transactions.update", { id: x.id, amount, note: `${amount}` });
  await c.sync([tx("q2", "2026-12-07", 50, "ZARA"), tx("q1", "2026-12-07", -50, "ZARA"), tx("q3", "2026-12-09", -8, "KIOSK 5 SOFIA")]);
  check("a purchase, its refund and a pending payment too", (await c.rows()).map((x) => [x.id, x.amount, x.note]), [[bought.id, -50, "-50"], [back.id, 50, "50"], [kiosk.id, -8, "-8"]]);
}

// A purchase and its refund on one day, and a bank that knows the direction of some payments only.
{
  const b = await bank();
  await b.sync([unsure("z2", "2026-12-07", 50, "REFUND ZARA"), unsure("z1", "2026-12-07", 50, "POS ZARA"), unsure("y1", "2026-12-08", 30, "HM"), tx("y2", "2026-12-08", -30, "HM")]);
  const from = await b.statement([row("2026-12-07", -50, "POS ZARA"), row("2026-12-07", 50, "REFUND ZARA"), row("2026-12-08", -30, "HM"), row("2026-12-08", 30, "HM")]);
  check("a purchase and its refund find their own rows", [await b.merge(from), await b.short()], [[0, 4], ["12-07 -50 POS ZARA", "12-07 50 REFUND ZARA", "12-08 -30 HM", "12-08 30 HM"]]);
  const c = await bank();
  await c.merge(await c.statement([row("2026-12-07", 50, "REFUND ZARA"), row("2026-12-07", -50, "POS ZARA")]));
  await c.sync([unsure("z1", "2026-12-07", 50, "POS ZARA"), unsure("z2", "2026-12-07", 50, "REFUND ZARA")]);
  check("in a sync too", await c.short(), ["12-07 -50 POS ZARA", "12-07 50 REFUND ZARA"]);
}

// What the user corrected in a statement's row (a misread sign, amount or day) is found again.
{
  const b = await bank();
  const from = await b.statement([row("2026-12-02", 45.2, "LIDL SOFIA"), row("2026-12-05", -2000, "SHELL"), row("2026-10-12", -9, "CINEMA"), row("2026-12-11", -60, "BAR")]);
  const by = Object.fromEntries((await rowsOf(from)).map((r) => [r.text, r.id]));
  await db.finance("transactions.update", { id: by["LIDL SOFIA"], amount: -45.2 });
  await db.finance("transactions.update", { id: by.SHELL, amount: -20 });
  await db.finance("transactions.update", { id: by.CINEMA, booked_at: "2026-12-10" });
  await db.finance("transactions.update", { id: by.BAR, amount: -30 }); // shared with a friend
  const right = [row("2026-12-02", -45.2, "LIDL SOFIA"), row("2026-12-05", -20, "SHELL"), row("2026-12-10", -9, "CINEMA"), row("2026-12-11", -30, "TAXI"), row("2026-12-11", -60, "BAR")];
  check("the next statement has the corrected rows already", (await db.finance("transactions.import_check", { account_id: from, rows: right })).existing, [0, 1, 2, 4]);
  await b.statement(right, from);
  check("so it adds only what is new", await amounts(from), [-45.2, -20, -9, -30, -30]);
  await b.merge(from);
  await b.sync([tx("m1", "2026-12-02", -45.2, "POS LIDL 118"), tx("m2", "2026-12-05", -20, "POS SHELL 77"), tx("m3", "2026-12-10", -9, "POS CINEMA"), tx("m4", "2026-12-11", -30, "POS TAXI"), tx("m5", "2026-12-11", -60, "POS BAR")]);
  check("and a sync after the merge finds them", await amounts(b.id), [-45.2, -20, -9, -30, -30]);
  const c = await bank();
  await c.sync([tx("n1", "2026-12-02", -45.2, "POS LIDL 118"), tx("n2", "2026-12-05", -20, "POS SHELL 77")]);
  const again = await c.statement([row("2026-12-02", 45.2, "LIDL SOFIA"), row("2026-12-05", -2000, "SHELL")]);
  for (const r of await rowsOf(again)) await db.finance("transactions.update", { id: r.id, amount: r.amount > 0 ? -45.2 : -20 });
  check("as does the merge itself", [await c.merge(again), await amounts(c.id)], [[0, 2], [-45.2, -20]]);
}

// Whether a payment without a direction is one side of a transfer isn't known either.
{
  const b = await bank();
  await b.sync([unsure("t1", "2026-12-18", 321, "PAYMENT 1")]);
  const pot = (await db.finance("accounts.add", { name: "Pot 2", bank: "Pot 2", kind: "bank", currency: "EUR" })).id;
  await db.finance("transactions.add", { account_id: pot, amount: -321, booked_at: "2026-12-18", description: "PAYMENT 2" });
  const pairs = async () => (await db.finance("transfers.candidates")).items.filter((c) => c.out.amount === -321);
  const waiting = async () => (await db.one("SELECT cnt FROM api.transfers_waiting()")).cnt;
  const before = await waiting();
  check("no transfer is suggested for it", (await pairs()).length, 0);
  const [r] = await b.rows();
  await db.finance("transactions.update", { id: r.id, amount: 321 });
  check("until the user says that it came in", [(await pairs()).length, await waiting()], [1, before + 1]);
  await b.sync([tx("t1", "2026-12-18", 321, "PAYMENT 1"), unsure("t2", "2026-12-19", 654, "PAYMENT 3")]);
  await db.finance("transactions.add", { account_id: pot, amount: -654, booked_at: "2026-12-19", description: "PAYMENT 4" });
  const [out] = (await rowsOf(pot)).filter((x) => x.amount === -654), [, into] = await b.rows();
  await db.finance("transfers.link", { out_id: out.id, in_id: into.id });
  check("linking it says so too", (await b.rows()).map((x) => [x.amount, x.unknown]), [[321, false], [654, false]]);
}

finish("directions");
