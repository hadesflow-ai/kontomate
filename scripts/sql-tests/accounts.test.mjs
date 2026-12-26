// Accounts added by hand, cards, one real account held twice, and merging.
import { account, asAdmin, balance, file, row, setNow, startAgain, undoFile } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const cat = (kind, n = 0) => cats.filter((c) => c.kind === kind)[n].id;
const tx = (external_id, booked_at, amount, description, more = {}) => ({ external_id, booked_at, amount, currency: "EUR", description, direction_known: true, ...more });
const connect = async (name, account, transactions, more = {}) => {
  await db.internal("sync.store", { provider: "enable_banking", connection: { external_id: `consent-${name}`, name, institution: name },
    accounts: [{ external_id: `uid-${name}`, name, kind: "bank", currency: "EUR", transactions, complete_from: "2026-09-22", sync_version: 2, ...account }], ...more });
  return (await db.one("SELECT id FROM accounts WHERE external_id = $1", [`uid-${name}`])).id;
};
const statement = (new_account, rows, more = {}) => db.finance("transactions.import", { new_account: { kind: "bank", currency: "EUR", ...new_account }, rows, files: file(`${new_account.name}-${rows[0].date}`), ...more });
const list = async (account_id, p = {}) => db.finance("transactions.list", { account_id, from: "2026-01-01", to: "2026-12-31", limit: 500, ...p });
const texts = async (id) => (await list(id)).items.map((r) => `${r.booked_at.slice(5)} ${r.amount} ${r.description}`);

// Added by hand.
{
  const { id } = await db.finance("accounts.add", { name: "Savings", kind: "bank", bank: "DSK", currency: "EUR", balance: 1500, balance_date: "2026-12-01", iban: "BG11STSA93000000001234" });
  const a = await account(db, id);
  check("an account added by hand", [a.name, a.platform, a.provider, a.kind, a.balance, a.anchor_date, a.iban, a.balance_editable], ["Savings", "DSK", "import", "bank", 1500, "2026-12-01", "BG…1234", true]);
  await db.finance("transactions.add", { account_id: id, amount: -40, booked_at: "2026-12-05", description: "Transfer fee" });
  check("typed transactions move its balance", await balance(db, id), 1460);
  const again = await db.finance("transactions.import", { new_account: { bank: "DSK", name: "Savings", kind: "bank", currency: "EUR", iban: "BG11STSA93000000001234" }, files: file("savings.pdf"), rows: [row("2026-12-06", 100, "INTEREST")] });
  check("a statement goes into it", [again.account_id, await balance(db, id)], [id, 1560]);
  check("the same account can't be added twice", await db.failsWith("accounts.add", { name: "savings", kind: "bank", bank: "DSK", currency: "EUR" }), "account_exists");
  check("nor the same IBAN under another name", await db.failsWith("accounts.add", { name: "Old", kind: "bank", bank: "Other", currency: "EUR", iban: "BG11STSA93000000001234" }), "account_exists");
  const card = (await db.finance("accounts.add", { name: "Visa", kind: "credit_card", currency: "EUR", balance: 320.5 })).id;
  check("a card's balance is what is owed", [await balance(db, card), (await account(db, card)).platform], [-320.5, "Visa"]);
  const empty = (await db.finance("accounts.add", { name: "Joint", kind: "bank", currency: "BGN" })).id;
  const one = await db.finance("transactions.import", { account_id: empty, files: file("Joint.pdf"), rows: [row("2026-12-06", 100, "GIFT")] });
  const undone = await undoFile(db, "Joint.pdf");
  check("undoing its only file leaves it", [one.inserted, undone.account_removed, (await account(db, empty)).balance], [1, false, null]);
  check("a kind it can't be", await db.failsWith("accounts.add", { name: "X", kind: "broker", currency: "EUR" }), "invalid_account_kind");
  check("no name", await db.failsWith("accounts.add", { kind: "bank", currency: "EUR" }), "missing_field:name");
}

// A bank account that turns out to be a credit card.
{
  const typed = (await db.finance("accounts.add", { name: "Mastercard", kind: "bank", currency: "EUR", balance: 450, balance_date: "2026-12-10" })).id;
  await db.finance("transactions.add", { account_id: typed, amount: -20, booked_at: "2026-12-12", description: "SHOES" });
  check("a positive balance needs an answer", await db.failsWith("accounts.update", { id: typed, kind: "credit_card" }), "owed_missing");
  check("nothing has changed until then", [(await account(db, typed)).kind, await balance(db, typed)], ["bank", 430]);
  await db.finance("accounts.update", { id: typed, kind: "credit_card", owed: true });
  check("owed: the balance is a debt", [(await account(db, typed)).kind, await balance(db, typed)], ["credit_card", -470]);
  check("also in the past days", (await account(db, typed)).history.every((h) => h.amount < 0), true);
  const paid = await statement({ bank: "UBB", name: "Card" }, [row("2026-12-01", -10, "TEA")], { closing_balance: { amount: 35 } });
  await db.finance("accounts.update", { id: paid.account_id, kind: "credit_card", owed: false });
  check("not owed: an overpaid card", await balance(db, paid.account_id), 35);
  await db.finance("accounts.update", { id: paid.account_id, kind: "bank" });
  check("and back to a bank account without a question", await balance(db, paid.account_id), 35);
}

// The same account, first imported and then connected.
{
  const IBAN = "BG80UBBS88881000005501";
  const old = await statement({ bank: "UBB", name: "Current", iban: IBAN }, [row("2026-08-10", -15, "OLD SHOP"), row("2026-11-25", 2000, "SALARY 25 Nov"), row("2026-11-28", -700, "RENT 28 Nov"), row("2026-11-29", -12, "PIZZA")],
    { closing_balance: { amount: 5000, date: "2026-11-30" } });
  const rent = (await list(old.account_id, { q: "RENT" })).items[0];
  await db.finance("transactions.set_category", { id: rent.id, category_id: cat("expense", 1), note: "Flat in Varna" });
  const usd = await statement({ bank: "UBB", name: "Dollars", currency: "USD", iban: IBAN }, [row("2026-11-25", 5, "INTEREST")]);
  check("one IBAN, two currencies: two accounts", usd.account_id !== old.account_id, true);
  const bank = await connect("UBB", { iban: IBAN, balance: { amount: 5000, currency: "EUR" } },
    [tx("e1", "2026-11-26", 2000, "ЗАПЛАТА"), tx("e2", "2026-11-28", -700, "НАЕМ"), tx("e3", "2026-11-29", -12, "PIZZA"), tx("e4", "2026-12-02", -12, "PIZZA")]);
  check("the imported one says it is the connected one", [(await account(db, old.account_id)).same_as, (await account(db, usd.account_id)).same_as, (await account(db, bank)).same_as], [bank, null, null]);
  const merged = await db.finance("accounts.merge", { from_id: old.account_id, into_id: bank });
  check("a payment both have stays once", [merged.moved, merged.duplicates], [1, 3]);
  check("the bank's rows stay", await texts(bank), ["12-02 -12 PIZZA", "11-29 -12 PIZZA", "11-28 -700 НАЕМ", "11-26 2000 ЗАПЛАТА", "08-10 -15 OLD SHOP"]);
  const kept = (await list(bank, { q: "НАЕМ" })).items[0];
  check("with the user's category and note", [kept.category_id, kept.category_source, kept.note], [cat("expense", 1), "user", "Flat in Varna"]);
  check("and the bank's balance", [await balance(db, bank), await account(db, old.account_id)], [5000, undefined]);
  const again = [tx("e1", "2026-11-26", 2000, "ЗАПЛАТА"), tx("e2", "2026-11-28", -700, "НАЕМ"), tx("e3", "2026-11-29", -12, "PIZZA"), tx("e4", "2026-12-02", -12, "PIZZA")];
  await connect("UBB", { iban: IBAN, balance: { amount: 4990, currency: "EUR" } }, again);
  check("the next sync changes nothing", [(await list(bank)).total, await balance(db, bank)], [5, 4990]);
  check("a connected account is no source", await db.failsWith("accounts.merge", { from_id: bank, into_id: usd.account_id }), "import_account_only");
}

// Statements that follow each other: equal payments on neighbouring days are different payments.
{
  const nov = await statement({ bank: "Fib", name: "November" }, [row("2026-11-02", -20, "GYM"), row("2026-11-29", -1.6, "METRO"), row("2026-11-30", -1.6, "METRO")]);
  const dec = await statement({ bank: "Fib", name: "December" }, [row("2026-12-01", -1.6, "METRO"), row("2026-12-02", -1.6, "METRO"), row("2026-12-09", -20, "GYM")]);
  check("neighbouring statements lose nothing", (await db.finance("accounts.merge", { from_id: dec.account_id, into_id: nov.account_id })).duplicates, 0);
  // The same month from two sources that book a day apart: each payment once.
  const csv = await statement({ bank: "Fib", name: "Csv" }, [row("2026-10-01", -5, "START"), row("2026-10-05", -120, "LIDL"), row("2026-10-06", -120, "LIDL"), row("2026-10-20", -5, "END")]);
  const pdf = await statement({ bank: "Fib", name: "Pdf" }, [row("2026-10-01", -5, "START"), row("2026-10-06", -120, "LIDL SOFIA"), row("2026-10-07", -120, "LIDL SOFIA"), row("2026-10-20", -5, "END")]);
  const both = await db.finance("accounts.merge", { from_id: pdf.account_id, into_id: csv.account_id });
  check("a payment booked a day apart is one payment", [both.moved, both.duplicates], [0, 4]);
}

// One account split over two names: what the user did in the one that goes moves to the one that stays.
{
  const rows = [row("2026-07-01", -500, "TO SAVINGS"), row("2026-07-03", -90, "GIFT SHOP"), row("2026-07-05", -60, "SHELL")];
  const good = await statement({ bank: "Tbi", name: "Good" }, rows), split = await statement({ bank: "Tbi", name: "Split" }, rows);
  const savings = await statement({ bank: "Tbi", name: "Pot" }, [row("2026-07-02", 500, "FROM CURRENT")]);
  const [shell, gift, out] = (await list(split.account_id)).items;
  await db.finance("transfers.link", { out_id: out.id, in_id: (await list(savings.account_id)).items[0].id });
  await db.finance("transactions.set_category", { id: gift.id, category_id: cat("expense", 3), note: "Birthday of Ana" });
  const car = (await db.finance("vehicles.upsert", { name: "Car" })).item.id;
  await db.one("INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, transaction_id) VALUES ($1, 'fuel', '2026-07-05', 60, $2) RETURNING id", [car, shell.id]);
  await db.finance("alerts.upsert", { kind: "low_balance", account_id: split.account_id, threshold: 10 }).catch(() => null);
  const dollars = (await db.finance("accounts.add", { name: "Dollars", bank: "Revolut", kind: "bank", currency: "USD", balance: 80 })).id;
  const { id: ruleId } = (await db.finance("alerts.upsert", { kind: "low_balance", account_id: dollars, threshold: 100 })).item;
  check("a balance alert says in which currency its limit is", (await db.finance("alerts.list")).items.find((r) => r.id === ruleId).account_currency, "USD");
  await db.finance("accounts.merge", { from_id: split.account_id, into_id: good.account_id });
  const now = await list(good.account_id);
  check("a linked transfer stays linked", [now.in_eur, now.out_eur, (await list(savings.account_id)).in_eur], [0, 150, 0]);
  const g = now.items.find((r) => r.description === "GIFT SHOP");
  check("category and note stay", [g.category_id, g.note], [cat("expense", 3), "Birthday of Ana"]);
  check("the car cost stays", (await db.one("SELECT sum(amount)::float8 AS s FROM vehicle_costs WHERE vehicle_id = $1", [car])).s, 60);
}

// From leva to euro.
{
  const lev = await statement({ bank: "DSK", name: "Current (BGN)", currency: "BGN", iban: "BG11STSA93000000007777" }, [row("2026-01-05", -195.58, "RENT"), row("2026-01-06", 391.17, "SALARY")], { closing_balance: { amount: 1955.83, date: "2026-01-06" } });
  const id = lev.account_id;
  await db.finance("accounts.update", { id, low_balance_threshold: 195.58 });
  await db.finance("transactions.add", { account_id: id, amount: -19.56, booked_at: "2026-01-08", description: "TAXI" });
  const before = await list(id);
  check("an account in leva", [await balance(db, id), (await account(db, id)).balance_eur], [1936.27, 990]);
  check("turns into euro", await db.finance("accounts.to_euro", { id }).then((r) => [r.currency, Math.round(r.balance * 100) / 100]), ["EUR", 990]);
  const a = await account(db, id);
  check("with its known balance and limit", [a.name, a.currency, a.anchor_amount, a.low_balance_threshold, a.balance_eur], ["Current (EUR)", "EUR", 1000, 100, 990]);
  const after = await list(id);
  check("its transactions keep their currency and sums", [after.items.map((r) => r.currency), after.in_eur, after.out_eur], [["BGN", "BGN", "BGN"], before.in_eur, before.out_eur]);
  await db.finance("transactions.add", { account_id: id, amount: -90, currency: "EUR", booked_at: "2026-01-09", description: "SHOES" });
  check("rows in euro and in leva add up", Math.round((await balance(db, id)) * 100) / 100, 900);
  check("only leva can", await db.failsWith("accounts.to_euro", { id }), "to_euro_lev_only");
  const euro = await statement({ bank: "DSK", name: "Current", iban: "BG11STSA93000000007777" }, [row("2026-02-05", -100, "RENT")], { closing_balance: { amount: 800, date: "2026-02-05" } });
  check("a new statement of the same IBAN goes into it", [euro.account_id, await balance(db, id)], [id, 800]);
  // A connected account whose bank switched while it was disconnected.
  const old = await connect("Tokuda", { currency: "BGN", iban: "BG11CREX93000000008888" }, [{ ...tx("t1", "2026-12-01", -10, "TEA"), currency: "BGN" }]);
  check("a connected account follows its bank", await db.failsWith("accounts.to_euro", { id: old }), "account_not_found");
  await db.internal("sync.store", { provider: "enable_banking", connection: { external_id: "consent-Tokuda-2", name: "Tokuda", institution: "Tokuda" },
    accounts: [{ external_id: "uid-Tokuda-2", name: "Tokuda", kind: "bank", currency: "EUR", iban: "BG11CREX93000000008888", transactions: [] }] });
  check("and comes back in euro with its history", [(await account(db, old)).currency, (await list(old)).total], ["EUR", 1]);
}

// 0.1.2 named a bank's account by its full IBAN when the bank gave no other name.
{
  const full = "BG80UBBS88881000005501", other = "DE89370400440532013000";
  const named = async (name, iban = full, provider = "enable_banking") => (await db.one(`WITH c AS (
      INSERT INTO connections (provider, external_id, name) VALUES ($1, gen_random_uuid()::text, 'Bank') RETURNING id)
    INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban) SELECT id, gen_random_uuid()::text, $2, 'bank', 'EUR', $3 FROM c RETURNING id`, [provider, name, iban])).id;
  const names = async (ids) => (await db.all("SELECT name FROM accounts WHERE id = ANY($1) ORDER BY id", [ids])).map((r) => r.name);
  const short = [await named(full, "BG…5501"), await named("bg80 ubbs 8888 1000 0055 01", "BG…5501"), await named(full), await named(other, "DE…3000")];
  const typed = ["Savings", `Savings ${full}`, other, "BG 2024 savings", "BG…5501"];
  const kept = [...await Promise.all(typed.map((name) => named(name, "BG…5501"))), await named(full, "BG…5501", "import"), await named(full, "BG…5501", "manual")];
  const before = await names(kept);
  await startAgain(db);
  check("a full IBAN as a bank account's name is shortened like the number itself", await names(short), ["BG…5501", "BG…5501", "BG…5501", "DE…3000"]);
  check("a name somebody typed stays, also one that is a number", [await names(kept), before.length], [before, 7]);
  await db.finance("accounts.update", { id: short[0], name: "Everyday" });
  await startAgain(db);
  check("once is enough", await names(short), ["Everyday", "BG…5501", "BG…5501", "DE…3000"]);
}

finish("accounts");
