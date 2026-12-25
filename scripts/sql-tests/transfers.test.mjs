// Money between own accounts: suggested, linked, and out of income and spending.
import { asAdmin, file, row, setNow, startAgain } from "./bank.mjs";
import { check, finish, openTestDb } from "./lib.mjs";

setNow("2026-12-20");
const db = await openTestDb();
const { items: cats } = await db.finance("categories.list");
const other = cats.find((c) => c.name === "Други приходи") ?? cats.find((c) => c.kind === "income");
const expense = cats.find((c) => c.kind === "expense").id;
const imp = async (name, rows) => (await db.finance("transactions.import", { rows, files: file(name), new_account: { bank: name, name, kind: "bank", currency: "EUR" } })).account_id;
const list = async (account_id, p = {}) => db.finance("transactions.list", { account_id, from: "2026-01-01", to: "2026-12-31", limit: 500, ...p });
const found = async () => (await db.finance("transfers.candidates")).items.map((c) => `${c.out.booked_at.slice(5)} ${c.out.description}`);
const month = async (m) => { const { totals } = await db.finance("budget.month", { month: m }); return [totals.income_eur, totals.expenses_eur]; };
/** Files rows as the AI job does. */
const ai = (ids, cat) => db.one("UPDATE transactions SET category_id = $2, category_source = 'ai' WHERE id = ANY($1) RETURNING id", [ids, cat]);

// 500 to savings every month, with the user's own name on both statements.
{
  await imp("Main", [10, 11, 12].map((m) => row(`2026-${m}-03`, -500, "IVAN IVANOV")));
  const savings = await imp("Savings", [10, 11, 12].map((m) => row(`2026-${m}-04`, 500, "Ivanov, Ivan")));
  check("transfers between own accounts are suggested", (await found()).length, 3);
  await ai((await list(savings)).items.map((r) => r.id), other.id);
  check("still after the AI filed one side", (await found()).length, 3);
}

// The same name on both sides, or the user's own on one of them.
{
  const a = await imp("Bank A", [row("2026-09-01", -70, "Standing order 12", { counterparty: "Maria Petrova" }), row("2026-09-05", -80, "CARD 1234 KAUFLAND"), row("2026-09-10", -90, "ПЕТЪР ГЕОРГИЕВ ДИМОВ"), row("2026-09-15", -11, "fee Ivan Ivanov")]);
  const b = await imp("Bank B", [row("2026-09-02", 70, "Salary part MARIA PETROVA"), row("2026-09-05", 80, "ACME LTD PAYROLL"), row("2026-09-10", 90, "ACME LTD BONUS"), row("2026-09-15", 11, "Ivan Ivanov")]);
  for (const id of [a, b]) await ai((await list(id)).items.map((r) => r.id), id === a ? expense : other.id);
  const here = async () => (await found()).filter((t) => t.startsWith("09-"));
  check("a name inside the other side's text counts, a fee and strangers don't", await here(), ["09-01 Standing order 12"]);
  check("a single name isn't enough", await db.failsWith("settings.set", { key: "own_names", value: ["Петър"] }), "own_names");
  check("nor something else than names", await db.failsWith("settings.set", { key: "own_names", value: "Петър Димов" }), "own_names");
  await db.finance("settings.set", { key: "own_names", value: ["Петър Димов", "Petar Dimov"] });
  check("the user's own name on one side does", await here(), ["09-10 ПЕТЪР ГЕОРГИЕВ ДИМОВ", "09-01 Standing order 12"]);
  check("and the AI is told", (await db.one("SELECT api.job_uncategorized(5, 1) AS j")).j.owner, ["Петър Димов", "Petar Dimov"]);
  await db.finance("settings.set", { key: "own_names", value: [] });
  check("without one it gets what it got before", (await db.one("SELECT api.job_uncategorized(5, 1) AS j")).j.owner, ["Me"]);
}

// Deleting categories.
{
  const from = await imp("July", [row("2026-07-01", -300, "TO POT"), row("2026-07-05", -40, "PIZZA")]);
  const to = await imp("Pot", [row("2026-07-01", 300, "FROM JULY")]);
  const [pizza, out] = (await list(from)).items;
  await db.finance("transfers.link", { out_id: out.id, in_id: (await list(to)).items[0].id });
  const own = (await list(from)).items.find((r) => r.id === out.id).category_id;
  const fun = (await db.finance("categories.upsert", { name: "Fun", kind: "expense" })).item.id;
  await db.finance("transactions.set_category", { id: pizza.id, category_id: fun });
  check("a linked transfer is in no total", await month("2026-07"), [0, 40]);
  await db.finance("categories.delete", { id: own });
  check("nor after its category is deleted", await month("2026-07"), [0, 40]);
  check("it stays a transfer", (await list(from)).items.find((r) => r.id === out.id).category_kind, "transfer");
  await db.finance("categories.delete", { id: fun });
  const now = (await list(from)).items.find((r) => r.id === pizza.id);
  check("other rows go back to the rules and the AI", [now.category_id, now.category_source], [null, null]);

  // Rows left behind by an earlier version.
  const left = [pizza.id, out.id, (await list(to)).items[0].id];
  await asAdmin(db, () => db.pg.query("UPDATE transactions SET category_id = NULL, category_source = 'user' WHERE id = ANY($1)", [left]));
  await startAgain(db);
  const after = (await list(from)).items;
  check("an update repairs what older versions left", after.map((r) => [r.category_kind, r.category_source]), [[null, null], ["transfer", "user"]]);
}

finish("transfers");
