// Overlapping statements: every payment once, also when one of the files is undone.
import { account, balance, file, row, setNow, undoFile } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const imp = (name, rows, more = {}) => db.finance("transactions.import", { rows, files: file(name), ...(more.account_id ? {} : { new_account: { bank: name, name, kind: "bank", currency: "EUR" } }), ...more });
const list = async (account_id, p = {}) => db.finance("transactions.list", { account_id, from: "2026-01-01", to: "2026-12-31", limit: 500, ...p });
const texts = async (id) => (await list(id)).items.map((r) => `${r.booked_at.slice(5)} ${r.amount} ${r.description}`);
const sums = async (id) => { const r = await list(id); return [r.in_eur, r.out_eur]; };
const undo = (name, more) => undoFile(db, name, more);
const look = (account_id, rows) => db.finance("transactions.import_check", { account_id, rows });
/** The page's way: look first, then send every row, the known and the likely ones unticked. */
const review = async (name, account_id, rows) => {
  const { existing, likely } = await look(account_id, rows);
  return imp(name, rows.map((r, i) => ([...existing, ...likely].includes(i) ? { ...r, skip: true } : r)), { account_id });
};

// Half a month, then the whole month; the half is undone.
{
  const half = [row("2026-11-02", 2000, "SALARY"), row("2026-11-05", -700, "RENT")];
  const { account_id: id } = await imp("half", half);
  const whole = await review("whole", id, [...half, row("2026-11-20", -50, "SHOES")]);
  check("the whole month adds what is new", [whole.inserted, whole.skipped], [1, 2]);
  check("undo tells what really goes", await undo("half", { dry_run: true }).then((r) => [r.transactions, r.kept]), [0, 2]);
  await undo("half");
  check("rows both files have stay", await sums(id), [2000, 750]);
  const again = await imp("half again", half, { account_id: id });
  check("the half can be imported again without doubling", [again.inserted, again.skipped, await sums(id)], [0, 2, [2000, 750]]);
  await undo("whole");
  check("and takes them over in turn", await sums(id), [2000, 700]);
  await undo("half again");
  check("the last file takes everything with it", (await list(id)).total + ((await account(db, id)) ? 1 : 0), 0);
}

// Equal amounts on one day: only as many as the statement has, and the right ones.
{
  const { account_id: id } = await imp("first", [row("2026-11-03", -20, "LIDL"), row("2026-11-04", -1.6, "METRO")]);
  const rows = [row("2026-11-03", -20, "SHELL FUEL"), row("2026-11-03", -20, "LIDL SOFIA BG"), row("2026-11-04", -1.6, "METRO"), row("2026-11-04", -1.6, "METRO")];
  check("the likest row is the known one", await look(id, rows), { existing: [1, 2], likely: [] });
  await review("second", id, rows);
  check("another payment of the same amount is added", await texts(id), ["11-04 -1.6 METRO", "11-04 -1.6 METRO", "11-03 -20 SHELL FUEL", "11-03 -20 LIDL"]);
  const third = await imp("third", [{ ...row("2026-11-03", -20, "TAXI"), skip: true }, row("2026-11-06", -9, "PIZZA"), { ...row("2026-11-07", -8, "NOT MINE"), skip: true }], { account_id: id });
  check("a row left out is never stored", [third.inserted, (await list(id, { q: "MINE" })).total], [1, 0]);
  const older = await imp("no skip", [row("2026-11-03", -20, "LIDL"), row("2026-11-03", -20, "SHELL FUEL"), row("2026-11-03", -20, "THIRD")], { account_id: id });
  check("without the rows left out the count decides", [older.inserted, older.skipped], [1, 2]);
}

// The same month as CSV and as PDF, a day apart.
{
  const { account_id: id } = await imp("csv", [row("2026-10-05", -120, "LIDL SOFIA"), row("2026-10-06", -200, "IKEA SOFIA")]);
  const pdf = [row("2026-10-06", -120, "Lidl 123 Sofia BG"), row("2026-10-07", -200, "IKEA Sofia"), row("2026-10-07", -120, "KAUFLAND")];
  check("the same payment on another day is likely, another shop isn't", await look(id, pdf), { existing: [], likely: [0, 1] });
  const done = await review("pdf", id, pdf);
  check("left out they stay one", [done.inserted, done.skipped, await sums(id)], [1, 2, [0, 440]]);
  await undo("csv");
  check("and they belong to the other file too", await sums(id), [0, 440]);
  const { account_id: both } = await imp("csv 2", [row("2026-10-05", -120, "LIDL SOFIA"), row("2026-10-06", -200, "IKEA SOFIA")]);
  await imp("pdf 2", pdf, { account_id: both });
  check("ticked they are stored: the user decides", await sums(both), [0, 760]);
}

// Statements that follow each other.
{
  const { account_id: id } = await imp("november", [row("2026-11-01", -1.6, "METRO"), row("2026-11-30", -1.6, "METRO")]);
  check("the next month's payment is no likely repeat", await look(id, [row("2026-12-01", -1.6, "METRO"), row("2026-12-31", -1.6, "METRO")]), { existing: [], likely: [] });
}

// A changed, a typed and a deleted row.
{
  const rows = [row("2026-09-01", -30, "GYM"), row("2026-09-02", -40, "SHOES"), row("2026-09-03", -5, "TEA")];
  const { account_id: id } = await imp("sept", rows.slice(0, 2));
  const [shoes, gym] = (await list(id)).items;
  await db.finance("transactions.update", { id: gym.id, amount: -15, booked_at: "2026-08-20" });
  await db.finance("transactions.update", { id: shoes.id, description: "Boots" });
  await db.finance("transactions.add", { account_id: id, booked_at: "2026-09-03", amount: -5, description: "Tea with Ana" });
  check("a row the user changed or typed is known", (await look(id, rows)).existing, [0, 1, 2]);
}

// Currencies, IBANs and rows nobody can read.
{
  const { account_id: id } = await imp("mixed", [row("2026-07-01", -10, "A", { currency: "€" }), row("2026-07-01", -10, "A", { currency: "лв." }), row("2026-07-01", -10, "A", { currency: "euro" }), row("2026-07-02", -10, "B", { currency: "??" })],
    { iban: "BG80 UBBS **** 5501" });
  check("currencies become codes, and leva euros", (await list(id)).items.map((r) => [r.amount, r.currency]), [[-10, "EUR"], [-10, "EUR"], [-5.11, "EUR"], [-10, "EUR"]]);
  check("another currency is another payment", (await look(id, [row("2026-07-01", -10, "A", { currency: "USD" }), row("2026-07-01", -10, "A", { currency: "BGN" })])).existing, [1]);
  check("a masked IBAN stops nothing", (await account(db, id)).iban, null);
  const next = await imp("mixed 2", [{ date: "??", amount: "", description: "Page 2", skip: true }, row("2026-07-05", -4, "C")], { account_id: id, iban: "BG80UBBS88881000005501" });
  check("nor does an unreadable row that is left out", [next.inserted, (await account(db, id)).iban], [1, "BG…5501"]);
  check("one that isn't does", await db.failsWith("transactions.import", { account_id: id, files: file("bad"), rows: [row("??", 1, "X")] }), "row_invalid:1");
  const fresh = await imp("fresh", [row("2026-07-01", -10, "A")], { iban: "BG11STSA93000000001234", closing_balance: { amount: 1955.83, currency: "BGN" } });
  check("a new account gets the statement's IBAN", (await account(db, fresh.account_id)).iban, "BG…1234");
  check("a closing balance in leva becomes euro", await balance(db, fresh.account_id), 1000);
  const leva = await imp("leva", [row("2026-07-03", -19.56, "B", { currency: "BGN" })], { account_id: fresh.account_id, closing_balance: { amount: 977.92 } });
  check("also when only its rows say so", [leva.balance_kept, await balance(db, fresh.account_id)], [false, 500]);
}

finish("imports");
