// The balance of cash, hand-added and imported accounts: a known balance plus the rows after it.
import { account, asAdmin, balance, file, row, setNow, startAgain, undoFile } from "./bank.mjs";
import { check, day, finish, openTestDb } from "./lib.mjs";

const bank = (name, more = {}) => ({ bank: `Bank ${name}`, name, kind: "bank", currency: "EUR", ...more });

setNow("2026-12-20");
const db = await openTestDb();
{
  const november = await db.finance("transactions.import", { new_account: bank("Older"), files: file("november.pdf"),
    closing_balance: { amount: 5000, date: "2026-11-30" }, rows: [row("2026-11-03", 2000, "SALARY"), row("2026-11-30", -500, "RENT")] });
  const id = november.account_id;
  check("a statement's closing balance is the balance", [await balance(db, id), november.balance_kept], [5000, false]);
  const june = await db.finance("transactions.import", { account_id: id, files: file("june.pdf"),
    closing_balance: { amount: 1200, date: "2026-06-30" }, rows: [row("2026-06-10", -40, "SHOP")] });
  check("an older statement doesn't replace a newer balance", [await balance(db, id), june.balance_kept], [5000, true]);

  // The user's own number wins over everything known before it, also when it is for an earlier day.
  await db.finance("accounts.set_balance", { id, amount: 4000, as_of: "2026-11-15" });
  check("a typed balance replaces the known one", await balance(db, id), 3500);
  const december = await db.finance("transactions.import", { account_id: id, files: file("december.pdf"),
    closing_balance: { amount: 4400, date: "2026-12-19" }, rows: [row("2026-12-01", 900, "BONUS")] });
  check("a newer statement replaces the typed one", [await balance(db, id), december.balance_kept], [4400, false]);
  await undoFile(db, "december.pdf");
  check("without that statement the typed balance counts again", await balance(db, id), 3500);
}

{
  const first = await db.finance("transactions.import", { new_account: bank("Wrong file"), files: file("good.pdf"),
    closing_balance: { amount: 5000, date: "2026-11-03" }, rows: [row("2026-11-03", 2000, "SALARY")] });
  const id = first.account_id;
  await db.finance("transactions.import", { account_id: id, files: file("other-account.pdf"),
    closing_balance: { amount: 48000, date: "2026-12-10" }, rows: [row("2026-12-10", 46000, "HOUSE SALE")] });
  check("the wrong file changes the balance", await balance(db, id), 48000);
  setNow("2026-12-22");
  await db.finance("imports.undo", { id: (await db.finance("imports.files", { q: "other-account" })).items[0].id });
  const a = await account(db, id);
  check("undoing it brings back the balance known before it", [a.balance, a.anchor_amount, a.anchor_date], [5000, 5000, "2026-11-03"]);
  check("and its number is gone from the history", a.history.map((h) => h.amount), [5000]);

  // The last known balance goes with its file: the account has none again.
  const plain = await db.finance("transactions.import", { new_account: bank("No balance"), files: file("plain.pdf"), rows: [row("2026-11-03", 10, "A")] });
  check("no balance without a known one", await balance(db, plain.account_id), null);
  await db.finance("transactions.import", { account_id: plain.account_id, files: file("with-balance.pdf"),
    closing_balance: { amount: 70, date: "2026-11-05" }, rows: [row("2026-11-05", 20, "B")] });
  check("the first known balance", await balance(db, plain.account_id), 70);
  await db.finance("imports.undo", { id: (await db.finance("imports.files", { q: "with-balance" })).items[0].id });
  check("undone: unknown again", await balance(db, plain.account_id), null);
}

setNow("2026-12-20");
{
  const part = await db.finance("transactions.import", { new_account: bank("Overlap"), files: file("part.pdf"),
    closing_balance: { amount: 3050, date: "2026-11-20" }, rows: [row("2026-11-20", -30, "FUEL")] });
  await db.finance("transactions.import", { account_id: part.account_id, files: file("whole.pdf"),
    closing_balance: { amount: 3000, date: "2026-11-30" }, rows: [row("2026-11-20", -30, "FUEL"), row("2026-11-28", -50, "SHOP")] });
  check("overlapping statements end on the closing balance of the later one", await balance(db, part.account_id), 3000);

  const same = await db.finance("transactions.import", { new_account: bank("Same day"), files: file("until-10.pdf"),
    closing_balance: { amount: 1000, date: "2026-12-10" }, rows: [row("2026-12-10", -5, "COFFEE")] });
  await db.finance("transactions.import", { account_id: same.account_id, files: file("from-10.pdf"),
    rows: [row("2026-12-10", -5, "COFFEE"), row("2026-12-10", -200, "RENT"), row("2026-12-12", -50, "SHOP")] });
  check("a row on the day of the known balance counts when it came later", await balance(db, same.account_id), 750);

  // Rows and account in different currencies: the lev account of a bank that moved to the euro.
  const lev = await db.finance("transactions.import", { new_account: bank("Lev", { currency: "BGN" }), files: file("2025.pdf"),
    closing_balance: { amount: 1955.83, date: "2025-12-31" }, rows: [row("2025-12-31", -10, "FEE")] });
  await db.finance("transactions.import", { account_id: lev.account_id, files: file("2026-01.pdf"),
    rows: [row("2026-01-05", 2000, "SALARY", { currency: "EUR" }), row("2026-01-06", -500, "RENT", { currency: "EUR" })] });
  check("rows in another currency are converted", (await account(db, lev.account_id)).balance_eur, 2500);
}

{
  const today = await day(db);
  const cash = (await db.finance("accounts.list")).items.find((a) => a.provider === "manual").id;
  const spend = (amount, description, booked_at = today) => db.finance("transactions.add", { amount, description, booked_at });
  await spend(-7, "Before the count");
  check("cash without a typed balance stays unknown", await balance(db, cash), null);
  await db.finance("accounts.set_balance", { id: cash, amount: 500 });
  check("a typed cash balance", await balance(db, cash), 500);
  const { item } = await spend(-20, "Market");
  check("a payment in cash lowers it", await balance(db, cash), 480);
  await spend(-30, "Yesterday's lunch", await day(db, -1));
  check("one from before the count was in it already", await balance(db, cash), 480);
  await db.finance("transactions.delete", { id: item.id });
  check("deleting the payment gives it back", await balance(db, cash), 500);
  await db.finance("accounts.set_balance", { id: cash, amount: 200 });
  await spend(-50, "Second count");
  check("every new count starts again", await balance(db, cash), 150);
}

// The balance typed first, the statement of that day after it. What was typed is the balance at the end of that day (the
// page says so), so none of its rows count on top.
{
  const rows = [row("2026-11-28", -10, "LIDL"), row("2026-11-30", -45.2, "BILLA"), row("2026-12-01", -5, "COFFEE")];
  const own = async (name, more) => (await db.finance("accounts.add", { name, bank: name, kind: "bank", currency: "EUR", ...more })).id;
  const pay = (id, amount, booked_at) => db.finance("transactions.add", { account_id: id, amount, description: "By hand", booked_at });
  const id = await own("Typed first", { balance: 1000, balance_date: "2026-11-30" });
  await db.finance("transactions.import", { account_id: id, files: file("typed-first.csv"), rows });
  check("the statement's rows of the typed day are in the balance already", await balance(db, id), 995);
  await pay(id, -20, "2026-11-30");
  check("so is a payment of that day typed in later", await balance(db, id), 995);
  await undoFile(db, "typed-first.csv");
  check("without the statement the typed balance is back", await balance(db, id), 1000);
  await db.finance("accounts.set_balance", { id, amount: 700, as_of: "2026-12-01" });
  await db.finance("transactions.import", { account_id: id, files: file("typed-first-2.csv"), rows: [...rows, row("2026-12-02", -1, "BUS")] });
  check("the same for a balance typed anew", await balance(db, id), 699);

  const now = await own("Typed today", { balance: 1000 }), today = await day(db);
  await db.finance("transactions.import", { account_id: now, files: file("until-today.csv"), rows: [row("2026-12-18", -10, "LIDL"), row(today, -45.2, "BILLA")] });
  check("and for today's balance and a statement that runs until today", await balance(db, now), 1000);
  await pay(now, -20, today);
  check("a payment typed in after today's balance counts", await balance(db, now), 980);

  const from = await own("Typed, then merged", { balance: 300, balance_date: "2026-12-10" }), into = await own("Merged into");
  await db.finance("accounts.merge", { from_id: from, into_id: into });
  await db.finance("transactions.import", { account_id: into, files: file("after-merge.csv"), rows: [row("2026-12-10", -50, "RENT"), row("2026-12-11", -1, "BUS")] });
  check("a merge keeps that", await balance(db, into), 299);
}

// Two entries of one account become one: the newer known balance counts, whichever side it was on.
for (const [from, into] of [["typed", "statement"], ["statement", "typed"]]) {
  const typed = (await db.finance("transactions.import", { new_account: bank(`Typed ${from}`), rows: [row("2026-11-10", -10, "A")] })).account_id;
  await db.finance("accounts.set_balance", { id: typed, amount: 100, as_of: "2026-11-01" });
  const statement = (await db.finance("transactions.import", { new_account: bank(`Statement ${from}`), files: file(`merge-${from}.pdf`),
    closing_balance: { amount: 900, date: "2026-11-30" }, rows: [row("2026-11-20", -20, "B"), row("2026-12-02", -30, "C")] })).account_id;
  const ids = { typed, statement };
  await db.finance("accounts.merge", { from_id: ids[from], into_id: ids[into] });
  const a = await account(db, ids[into]);
  check(`merging into the ${into} side keeps the newer balance`, [a.balance, a.anchor_date], [870, "2026-11-30"]);
}

// A balance written while days were counted in UTC can lie a day ahead of the computer's day.
{
  const cash = (await db.finance("accounts.list")).items.find((a) => a.provider === "manual").id;
  await db.one("INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES ($1, current_date + 1, 999, 'EUR') RETURNING account_id", [cash]);
  await db.finance("accounts.set_balance", { id: cash, amount: 12 });
  check("a balance dated tomorrow doesn't hide today's", await balance(db, cash), 12);
}

// Data from 0.1.2: a cash balance was a number no row moved, and an imported balance had no moment.
{
  const db = await openTestDb();
  const today = await day(db);
  const imported = await db.finance("transactions.import", { new_account: bank("From 0.1.2"), files: file("old.pdf"),
    rows: [row("2026-11-20", -10, "A"), row("2026-11-30", -20, "B"), row("2026-12-05", -30, "C")] });
  const cash = (await db.finance("accounts.list")).items.find((a) => a.provider === "manual").id;
  await db.finance("transactions.add", { amount: -20, description: "Never counted", booked_at: today });
  await db.finance("transactions.add", { amount: -5, description: "Planned", booked_at: await day(db, 3) });
  await asAdmin(db, async () => {
    await db.pg.exec("ALTER TABLE accounts DROP COLUMN anchor_seq");
    await db.pg.query("UPDATE accounts SET anchor_amount = 1000, anchor_date = '2026-11-30' WHERE id = $1", [imported.account_id]);
    await db.pg.query("UPDATE accounts SET anchor_amount = NULL, anchor_date = NULL WHERE id = $1", [cash]);
    await db.pg.query(`INSERT INTO balance_snapshots (user_id, account_id, as_of, amount, currency) VALUES
      (1, $1, current_date - 12, 333.33, 'EUR'), (1, $2, current_date - 2, 970, 'EUR')`, [cash, imported.account_id]);
  });
  await startAgain(db);
  check("the first start after the update leaves every balance as it was", [await balance(db, cash), await balance(db, imported.account_id)], [333.33, 970]);
  await db.finance("transactions.add", { amount: -3.33, description: "After the update", booked_at: today });
  check("and from then on cash rows count", await balance(db, cash), 330);
  await db.finance("transactions.import", { account_id: imported.account_id, files: file("new.pdf"), rows: [row("2026-11-30", -15, "Known there"), row("2026-12-18", -70, "D")] });
  check("an imported account goes on from its balance", await balance(db, imported.account_id), 900);
  await startAgain(db);
  check("later starts change nothing", [await balance(db, cash), await balance(db, imported.account_id)], [330, 900]);
}

finish("balances");
