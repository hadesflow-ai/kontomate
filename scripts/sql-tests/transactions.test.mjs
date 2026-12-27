// Changing, deleting and finding transactions of any account, and the totals of the list.
import { balance, file, row, setNow } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const cat = (kind, n = 0) => cats.filter((c) => c.kind === kind)[n].id;
const tx = (external_id, booked_at, amount, description, more = {}) => ({ external_id, booked_at, amount, currency: "EUR", description, direction_known: true, ...more });
const FULL = { complete_from: "2026-09-22", sync_version: 2 };
const store = (name, transactions, more = FULL) => db.internal("sync.store", {
  provider: "enable_banking", connection: { external_id: `consent-${name}`, name: `Bank ${name}`, institution: `Bank ${name}` },
  accounts: [{ external_id: `uid-${name}`, name, kind: "bank", currency: "EUR", balance: { amount: 100, currency: "EUR" }, transactions, ...more }],
});
const idOf = async (name) => (await db.one("SELECT id FROM accounts WHERE external_id = $1", [`uid-${name}`])).id;
const list = async (p = {}) => db.finance("transactions.list", { from: "2026-01-01", to: "2026-12-31", limit: 500, ...p });
const rowsOf = async (name) => (await list({ account_id: await idOf(name) })).items;
const find = async (name, text) => (await rowsOf(name)).find((r) => r.description === text);
const update = (id, fields) => db.finance("transactions.update", { id, ...fields });
const imported = async (name, rows, more = {}) => (await db.finance("transactions.import", { new_account: { bank: name, name, kind: "bank", currency: "EUR" }, rows, files: file(name), ...more })).account_id;

// What the user changes on a bank's row survives every sync; the rest keeps following the bank.
{
  const rows = [tx("a", "2026-12-10", -45.2, "LIDL SOFIA"), tx("b", "2026-12-11", -20, "POS 1234")];
  await store("edit", rows);
  const lidl = await find("edit", "LIDL SOFIA"), pos = await find("edit", "POS 1234");
  const { item } = await update(lidl.id, { amount: -40.2, booked_at: "2026-12-08", description: "Lidl, my half", counterparty: "Lidl", note: "Ana paid 5", category_id: cat("expense", 1) });
  check("a changed transaction comes back", [item.booked_at, item.amount, item.description, item.counterparty, item.note, item.category_id, item.category_source],
    ["2026-12-08", -40.2, "Lidl, my half", "Lidl", "Ana paid 5", cat("expense", 1), "user"]);
  check("its changed fields are listed", [...item.edited].sort(), ["amount", "booked_at", "counterparty", "description"]);
  await update(pos.id, { description: "Bakery" });
  await store("edit", [tx("a2", "2026-12-10", -45.2, "LIDL SOFIA", { old_ids: ["a"] }), tx("b", "2026-12-11", -20, "POS 1234 SOFIA")]);
  await store("edit", [tx("a3", "2026-12-10", -45.2, "LIDL SOFIA"), tx("b", "2026-12-11", -20, "POS 1234 SOFIA")]);
  const now = await rowsOf("edit");
  check("a sync leaves the user's fields alone", now.map((r) => [r.booked_at, r.amount, r.description]), [["2026-12-11", -20, "Bakery"], ["2026-12-08", -40.2, "Lidl, my half"]]);
  check("the last booked day is the bank's, not the user's",
    (await db.internal("connections.bank_sessions")).items.find((s) => s.session_id === "consent-edit").accounts[0].last_booked, "2026-12-11");
  const back = (await update(lidl.id, { amount: -45.2, booked_at: "2026-12-10", description: "LIDL SOFIA", counterparty: null })).item;
  check("back to the bank's values: nothing counts as changed", [back.edited, back.bank_values], [[], null]);
  check("a connected account keeps the bank's balance", await balance(db, await idOf("edit")), 100);
  check("a missing transaction", await db.failsWith("transactions.update", { id: 999999, note: "x" }), "transaction_not_found");
  check("a date must be a date", await db.failsWith("transactions.update", { id: lidl.id, booked_at: "" }), "invalid_date");
}

// Money in or out, when the bank doesn't say it.
{
  await store("unsure", [tx("u1", "2026-12-10", 60, "SHELL FUEL", { direction_known: false }), tx("u2", "2026-12-11", 25, "ANA", { direction_known: false })]);
  const acc = await idOf("unsure");
  const open = await list({ account_id: acc, direction: "unknown" });
  check("rows without a direction can be listed", open.items.map((r) => [r.description, r.direction_unknown]), [["ANA", true], ["SHELL FUEL", true]]);
  const [ana, shell] = open.items;
  await update(shell.id, { amount: -60 });
  await update(ana.id, { amount: 25 });
  const again = [tx("u1b", "2026-12-10", 60, "SHELL FUEL", { direction_known: false }), tx("u2", "2026-12-11", 25, "ANA", { direction_known: false })];
  await store("unsure", again);
  await store("unsure", again);
  check("the answer survives the next syncs", (await rowsOf("unsure")).map((r) => [r.amount, r.direction_unknown]), [[25, false], [-60, false]]);

  // The form's way back to the bank's amount takes the bank's side with it, if it gave one.
  const original = async (id, fields = {}) => (await update(id, fields)).item.bank_values;
  check("the bank gave the amount, not the side", await original(shell.id), { amount: 60, direction_unknown: true });
  check("also after another change", await original(shell.id, { amount: -45 }), { amount: 60, direction_unknown: true });
  await update(shell.id, { amount: 60 });
  await store("unsure", again);
  const other = await find("unsure", "SHELL FUEL");
  check("another answer is the user's too", [other.amount, other.direction_unknown, other.edited, await original(shell.id)], [60, false, ["amount"], { amount: 60, direction_unknown: true }]);
  await store("unsure", [tx("u1b", "2026-12-10", -60, "SHELL FUEL"), again[1]]);
  check("once the bank gives the side, it is the bank's", await original(shell.id), { amount: -60 });
  await store("sure", [tx("s1", "2026-12-10", 50, "REFUND LIDL")]);
  check("money in, as the bank said", await original((await find("sure", "REFUND LIDL")).id, { amount: -60 }), { amount: 50 });

  const [from, to] = await db.all(`INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, edited, bank_values, direction_unknown)
    VALUES ($1, 'h1', '2026-12-13', -8, 'EUR', 'KIOSK', '{amount}', '{"amount": 9}', false), ($1, 'h2', '2026-12-13', 9, 'EUR', 'KIOSK', '{}', NULL, true) RETURNING id`, [acc]);
  await db.all("SELECT api.hand_over($1, $2)", [from.id, to.id]);
  check("an answer handed over to a row without a side", (await db.one("SELECT amount::float AS amount, direction_unknown AS unknown, bank_values AS bank FROM transactions WHERE id = $1", [to.id])),
    { amount: -8, unknown: false, bank: { amount: 9, direction_unknown: true } });
}

// A deleted bank row stays deleted, one row for one deletion, also under another id or once it books.
{
  const metro = (n, id = `m${n}`, more = {}) => tx(id, "2026-12-12", -1.6, "METRO", more);
  await store("gone", [metro(1), metro(2), tx("x", "2026-12-13", -9, "SPAM"), tx("p-1", "2026-12-18", -30, "HOLD BAR", { is_pending: true })]);
  const rows = await rowsOf("gone");
  const gone = await db.finance("transactions.delete", { ids: [rows.find((r) => r.description === "METRO").id, rows.find((r) => r.description === "SPAM").id, rows.find((r) => r.is_pending).id] });
  check("several rows go at once", gone, { ok: true, deleted: 3 });
  for (const n of [1, 2, 3]) {
    await store("gone", [metro(1, `m1-${n}`), metro(2, `m2-${n}`), tx(`x-${n}`, "2026-12-13", -9, "SPAM"), tx("e-1", "2026-12-19", -30, "BAR SOFIA", { old_ids: [`c-${n}`, "p-1"] })]);
    check(`they stay deleted after sync ${n}`, (await rowsOf("gone")).map((r) => r.description), ["METRO"]);
  }
  await store("gone", [metro(1), metro(2), metro(3)]);
  check("a new payment like it is stored", (await rowsOf("gone")).length, 2);
  check("the text of a deleted row isn't kept", (await db.all("SELECT txt FROM deleted_transactions WHERE txt ~* 'spam|metro|bar'")).length, 0);
}

// Imported and typed rows move their account's balance.
{
  const id = await imported("Statement", [row("2026-12-01", 2000, "SALARY"), row("2026-12-05", -100, "SHOES")], { closing_balance: { amount: 1000, date: "2026-12-01" } });
  check("the balance before", await balance(db, id), 900);
  const shoes = (await list({ account_id: id, q: "SHOES" })).items[0];
  await update(shoes.id, { amount: -120 });
  check("a changed amount moves the balance", await balance(db, id), 880);
  await update(shoes.id, { booked_at: "2026-11-30" });
  check("a row moved before the known balance is part of it", await balance(db, id), 1000);
  await db.finance("transactions.delete", { id: shoes.id });
  const typed = (await db.finance("transactions.add", { account_id: id, booked_at: "2026-12-10", amount: -30, description: "Cash from the ATM" })).item;
  check("a row can be typed into an imported account", await balance(db, id), 970);
  check("a typed row has no original to go back to", (await update(typed.id, { amount: -35 })).item.edited, []);
  await db.finance("transactions.delete", { ids: [typed.id] });
  check("and deleted again", await balance(db, id), 1000);
  check("a connected account gets its rows from the bank",
    await db.failsWith("transactions.add", { account_id: await idOf("edit"), amount: -5, description: "x" }), "manual_tx_manual_accounts");
}

// A linked transfer ends when one side changes its day or amount, or goes.
{
  const from = await imported("Current", [1, 2, 3].map((n) => row(`2026-10-0${n}`, -500 - n, `TO SAVINGS ${n}`)));
  const to = await imported("Savings", [1, 2, 3].map((n) => row(`2026-10-0${n}`, 500 + n, `FROM CURRENT ${n}`)));
  const outs = (await list({ account_id: from })).items, ins = (await list({ account_id: to })).items;
  for (const o of outs) await db.finance("transfers.link", { out_id: o.id, in_id: ins.find((i) => i.amount === -o.amount).id });
  const totals = async () => { const r = await list({ account_id: from }); return [r.in_eur, r.out_eur]; };
  check("a linked transfer is no spending", await totals(), [0, 0]);
  await update(outs[0].id, { note: "only a note" });
  check("a note leaves the link", await totals(), [0, 0]);
  await update(outs[0].id, { amount: -503.5 });
  check("another amount ends it", await totals(), [0, 503.5]);
  await update(ins.find((i) => i.amount === 502).id, { booked_at: "2026-10-04" });
  check("so does another day, on either side", await totals(), [0, 1005.5]);
  await db.finance("transactions.delete", { ids: [ins.find((i) => i.amount === 501).id] });
  check("and deleting one side", await totals(), [0, 1506.5]);
  check("no link is left on one side only", (await db.one("SELECT count(*)::int AS n FROM transactions WHERE transfer_peer_id IS NOT NULL")).n, 0);
}

// A car cost made from a transaction follows it.
{
  const id = await imported("Car", [row("2026-11-10", -60, "SHELL")]);
  const [shell] = (await list({ account_id: id })).items;
  const car = (await db.finance("vehicles.upsert", { name: "Car" })).item.id;
  await db.one("INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, transaction_id) VALUES ($1, 'fuel', '2026-11-10', 60, $2) RETURNING id", [car, shell.id]);
  await update(shell.id, { amount: -65.5, booked_at: "2026-11-12" });
  const cost = () => db.all("SELECT spent_at::text AS day, amount::float8 AS amount FROM vehicle_costs WHERE transaction_id = $1", [shell.id]);
  check("a car cost follows its transaction", await cost(), [{ day: "2026-11-12", amount: 65.5 }]);
  await update(shell.id, { amount: 65.5 });
  check("money in is no cost", await cost(), []);
}

// Totals: the category decides, transfers and pending rows count nowhere, also with a filter.
{
  const id = await imported("Totals", [row("2026-08-01", 2000, "SALARY"), row("2026-08-02", -640, "IKEA"), row("2026-08-05", 40, "IKEA REFUND"), row("2026-08-06", -500, "TO SAVINGS"),
    row("2026-08-07", -3, "SALE 20% OFF"), row("2026-08-08", 3, "UNDER_SCORE \\ ROW")]);
  const to = await imported("Totals savings", [row("2026-08-06", 500, "FROM CURRENT")]);
  const find1 = async (q) => (await list({ account_id: id, q })).items[0].id;
  for (const r of (await list({ account_id: id, q: "IKEA" })).items) await db.finance("transactions.set_category", { id: r.id, category_id: cat("expense", 2) });
  await db.finance("transfers.link", { out_id: await find1("TO SAVINGS"), in_id: (await list({ account_id: to })).items[0].id });
  const sums = async (p) => { const r = await list({ from: "2026-08-01", to: "2026-08-31", account_id: id, ...p }); return [r.total, r.in_eur, r.out_eur]; };
  const all = await sums({});
  check("a refund is less spending, a transfer is neither", all, [6, 2003, 603]);
  const month = (await db.finance("budget.month", { month: "2026-08" })).totals;
  check("the same as the budget says", [month.income_eur, month.expenses_eur], all.slice(1));
  check("money out: the refund with it", await sums({ direction: "out" }), [4, 0, 603]);
  check("money in", await sums({ direction: "in" }), [2, 2003, 0]);
  const texts = async (q) => (await list({ account_id: id, q })).items.map((r) => r.description);
  check("% is a character", await texts("%"), ["SALE 20% OFF"]);
  check("_ too", await texts("r_s"), ["UNDER_SCORE \\ ROW"]);
  check("and \\", await texts("\\"), ["UNDER_SCORE \\ ROW"]);
  check("a part of a word still finds it", await texts("ikea"), ["IKEA REFUND", "IKEA"]);
  check("what the filter shows is what gets a new category",
    (await db.finance("transactions.recategorize", { from: "2026-08-01", to: "2026-08-31", account_id: id, category_id: String(cat("expense", 2)), direction: "out" })).reset, 2);
}

// Without dates it is the last 30 days: today and the 29 before it, the same ones as in the cash flow.
{
  const id = await imported("month", [row("2026-11-20", -7, "30 DAYS AGO"), row("2026-11-21", -5, "29 DAYS AGO"), row("2026-12-20", -3, "TODAY")]);
  check("without dates the list has 30 days", (await db.finance("transactions.list", { account_id: id })).items.map((r) => r.description), ["TODAY", "29 DAYS AGO"]);
  const all = await db.finance("transactions.list", { limit: 1 }), flow = await db.finance("dashboard.cashflow", { days: 30 });
  check("and the totals of the cash flow", [all.in_eur, all.out_eur], [flow.income_eur, flow.expenses_eur]);
}

finish("transactions");
