/**
 * Importing a file: reading it, the review and what is saved, against a pretend server (fetch), without a browser.
 * Run: npm run test:ui -- import
 */
import type { Account } from "@/lib/finance-types";
import { checkRows, chooseFiles, chooseKind, discardReview, getDraft, patchReview, readFiles, resetDraft, saveReview, setDraft, startImport, updateRow } from "@/lib/import-draft";
import { closingAmount, closingDay, isSkipped, type HoldingRow, type TxRow } from "@/lib/import-review";
import { activate, check, done } from "./setup";

await activate("en");
const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
(globalThis as Record<string, unknown>).window = globalThis;

// --- The pretend server -------------------------------------------------------------------------------------------
type Body = Record<string, unknown>;
const calls: { name: string; params: Body }[] = [];
const answers: Record<string, (p: Body) => unknown> = {};
globalThis.fetch = (async (url: string, init: { body: string }) => {
  const body = JSON.parse(init.body) as Body;
  const name = String(url).endsWith("/finance") ? String(body.method) : String(url).split("/").pop()!;
  const params = (name === body.method ? body.params : body) as Body;
  calls.push({ name, params });
  await new Promise((r) => setTimeout(r, 5));
  const answer = await answers[name]?.(params);
  const failed = answer instanceof Error;
  return { ok: !failed, status: failed ? 400 : 200, text: async () => JSON.stringify(failed ? { error: answer.message } : answer ?? {}) } as Response;
}) as typeof fetch;
const sent = (name: string) => calls.filter((c) => c.name === name);
const csv = (name: string, text = name) => new File([`date,amount\n${text}`], name, { type: "text/csv" });
const account = (id: number, over: Partial<Account> = {}) => ({ id, name: "Current", platform: "Postbank", provider: "import", kind: "bank", currency: "EUR", iban: null, balance: null, ...over }) as Account;
const flow = { accounts: [account(1), account(2, { iban: "BG…5501" }), account(3, { kind: "credit_card" }), account(4, { iban: "BG…7702" })], refresh: () => {} };
const statement = (over: Body = {}) => ({ platform: "Postbank", currency: "EUR", notes: "", rows: [
  { date: "2026-12-01", amount: -45.9, description: "Lidl" }, { date: "2026-12-02", amount: 1200, description: "Salary" }, { date: "2026-12-03", amount: -9.99, description: "Spotify" }], ...over });
answers["imports.check"] = () => ({ items: [] });
answers["transactions.import_check"] = () => ({ existing: [], likely: [] });
answers["transactions.import"] = (p) => ({ ok: true, inserted: (p.rows as Body[]).filter((r) => !r.skip).length, skipped: 0, account_id: p.account_id ?? 9, balance_kept: false });
answers.categorize = () => ({ updated: 2, remaining: 0 });
async function read(over: Body = {}, to = "1", file = csv(`${Math.random()}.csv`)) {
  calls.length = 0;
  answers["import-extract"] = () => statement(over);
  setDraft({ account: to });
  await chooseFiles([file]);
  await readFiles(flow);
}

// --- Reading ------------------------------------------------------------------------------------------------------
await chooseFiles([csv("a.csv")]);
answers["import-extract"] = () => statement();
setDraft({ account: "1" });
await Promise.all([readFiles(flow), readFiles(flow), readFiles(flow)]);
check("a double click asks the AI once", sent("import-extract").length === 1, sent("import-extract").length);
check("the review opens with every row", getDraft().review?.rows.length === 3 && getDraft().reading === null);

answers["import-extract"] = () => new Error("ai_timeout");
await chooseFiles([csv("bad.csv")]);
await readFiles(flow);
check("a file that can't be read says why and keeps the file", getDraft().review === null && !!getDraft().problem?.text && getDraft().files.length === 1, getDraft().problem);
await read({ rows: [], notes: "No table on this page" });
check("a file without rows opens no empty review", getDraft().review === null && getDraft().problem?.text === "No table on this page", getDraft().problem);
answers["imports.check"] = (p) => ({ items: [{ sha256: (p.hashes as string[])[0], file_name: "old.csv", imported_at: "2026-12-05T10:00:00Z" }] });
await chooseFiles([csv("old.csv")]);
check("a file imported before is refused with its name", getDraft().files.length === 0 && /old\.csv/.test(getDraft().problem?.text ?? ""), getDraft().problem);
answers["imports.check"] = () => ({ items: [] });

// --- While a file is being read or saved ------------------------------------------------------------------------------
const kinds = () => sent("import-extract").map((c) => c.params.kind).join();
/** Does something while the server answers the first call of a step. */
const during = async (call: string, step: () => Promise<void>, change: () => unknown) => {
  const answer = answers[call];
  let got: unknown;
  answers[call] = (p) => { answers[call] = answer; got = change(); return answer(p); };
  await step();
  return got;
};
answers["import-extract"] = (p) => (p.kind === "purchases" ? { platform: "Tavex", currency: "EUR", rows: [{ date: "2026-12-05", symbol: "XAU", quantity: 1, total: 90, currency: "EUR" }] } : statement());
chooseKind("purchases");
await chooseFiles([csv("r1.csv"), csv("r2.csv"), csv("r3.csv")]);
calls.length = 0;
await during("import-extract", () => readFiles(flow), () => setDraft({ kind: "transactions", platform: "" }));
check("every file is read as what it was chosen as", kinds() === "purchases,purchases,purchases", kinds());
check("and the review is of that kind and platform", getDraft().kind === "purchases" && getDraft().platform === "Tavex" && getDraft().review?.kind === "purchases", getDraft());
discardReview();
chooseKind("transactions");
setDraft({ account: "1" });
await chooseFiles([csv("dec.csv")]);
await during("import-extract", () => readFiles(flow), () => setDraft({ account: "3" }));
check("a statement goes where it was meant to go", getDraft().account === "1", getDraft().account);
discardReview();
for (const [k, target] of [["transactions", "2"], ["holdings", "Kraken"]] as const) {
  await chooseFiles([csv(`${k}.csv`)]);
  check(`no other import starts while a file is read (${k})`, await during("import-extract", () => readFiles(flow), () => startImport(k, target)) === false && getDraft().account === "1" && getDraft().files.length === 1 && getDraft().review?.kind === "transactions", getDraft());
  calls.length = 0;
  check("nor while it is saved", await during("transactions.import_check", () => saveReview(flow), () => startImport(k, target)) === false && sent("transactions.import")[0]?.params.account_id === 1, sent("transactions.import"));
  check("nor while files are looked up", await during("imports.check", () => chooseFiles([csv(`${k} 2.csv`)]), () => startImport(k, target)) === false && getDraft().account === "1" && getDraft().files.length === 1, getDraft());
}
check("then it does, with its target and without the old file", startImport("transactions", "2") && getDraft().account === "2" && !getDraft().files.length, getDraft());
answers["import-extract"] = () => statement();

// --- After "Delete everything" -------------------------------------------------------------------------------------
await read({ currency: "USD" });
resetDraft();
check("nothing of the import stays", !getDraft().review && !getDraft().files.length && !getDraft().account && !getDraft().saved, getDraft());
await chooseFiles([csv("d1.csv"), csv("d2.csv")]);
calls.length = 0;
await during("import-extract", () => readFiles(flow), resetDraft);
check("nor of files that were being read", !getDraft().review && !getDraft().reading && !getDraft().problem && sent("import-extract").length === 1, [getDraft(), sent("import-extract").length]);

// --- Which rows are saved -------------------------------------------------------------------------------------------
answers["transactions.import_check"] = () => ({ existing: [0], likely: [2] });
await read();
let rows = getDraft().review!.rows as TxRow[];
check("rows that are there, or probably there, start unticked", isSkipped(rows[0]) && !isSkipped(rows[1]) && isSkipped(rows[2]), rows);
updateRow(1, { skip: true });
updateRow(2, { skip: false });
updateRow(0, { skip: false });
await saveReview(flow);
let saved = sent("transactions.import").at(-1)!.params;
check("every row of the statement is sent, the unticked ones with skip", JSON.stringify((saved.rows as Body[]).map((r) => [r.description, r.skip ?? false])) === '[["Lidl",true],["Salary",true],["Spotify",false]]', saved.rows);
check("no review-only field is sent", (saved.rows as Body[]).every((r) => Object.keys(r).every((k) => ["date", "amount", "description", "counterparty", "currency", "skip"].includes(k))), saved.rows);
check("the file is recorded with the rows it added", JSON.stringify((saved.files as Body[]).map((f) => f.rows)) === "[1]", saved.files);
check("the review is closed and the result stays on the page", getDraft().review === null && getDraft().files.length === 0 && getDraft().saved?.count === 1, getDraft().saved);

// Another account has other rows already: the marks follow the account, the user's ticks stay.
answers["transactions.import_check"] = (p) => (p.account_id === 1 ? { existing: [0], likely: [] } : { existing: [], likely: [1] });
await read();
updateRow(2, { skip: true });
setDraft({ account: "2" });
await checkRows(flow);
rows = getDraft().review!.rows as TxRow[];
check("the marks follow the chosen account", JSON.stringify(rows.map(isSkipped)) === "[false,true,true]", rows);
setDraft({ account: "new", newAccount: { bank: "DSK", name: "Savings", kind: "bank", currency: "EUR" } });
await checkRows(flow);
check("a new account has none of them", JSON.stringify((getDraft().review!.rows as TxRow[]).map(isSkipped)) === "[false,false,true]");

// Rows found to be there only when saving are shown first, not saved in silence and not added twice.
answers["transactions.import_check"] = () => ({ existing: [], likely: [] });
await read();
answers["transactions.import_check"] = () => ({ existing: [], likely: [1] });
calls.length = 0;
await saveReview(flow);
check("a row that turns out to be there is shown before anything is saved", sent("transactions.import").length === 0 && isSkipped((getDraft().review!.rows as TxRow[])[1]) && !!getDraft().review!.problem, getDraft().review?.problem);
await saveReview(flow);
check("saving again goes through", sent("transactions.import").length === 1 && getDraft().review === null);
answers["transactions.import_check"] = () => ({ existing: [], likely: [] });

await read();
await Promise.all([saveReview(flow), saveReview(flow)]);
check("a double click saves once", sent("transactions.import").length === 1, sent("transactions.import").length);

await read();
updateRow(0, { amount: "abc" });
calls.length = 0;
await saveReview(flow);
check("a row that isn't a number is never sent", sent("transactions.import").length === 0 && getDraft().review !== null);
updateRow(0, { skip: true });
await saveReview(flow);
check("left out, it doesn't stand in the way", (sent("transactions.import")[0]?.params.rows as Body[])?.[0].skip === true, sent("transactions.import"));

answers["transactions.import"] = () => new Error("import_account_only");
await read();
await saveReview(flow);
check("a failed save keeps the review and says why", getDraft().review?.rows.length === 3 && !!getDraft().review?.problem && !getDraft().saving, getDraft().review?.problem);
answers["transactions.import"] = (p) => ({ ok: true, inserted: 3, skipped: 0, account_id: p.account_id ?? 9, balance_kept: true });

// --- The statement's own facts --------------------------------------------------------------------------------------
await read({ iban: "BG…5501", period: { from: "2026-11-15", to: "2026-12-14" }, closing_balance: { amount: 1234.56, date: null } }, "1");
check("the statement's IBAN picks the account", getDraft().account === "2" && getDraft().review?.pickedByIban === true, getDraft().account);
check("the balance is the one in the file, on the last day of its period", closingAmount(getDraft().review!, false) === 1234.56 && closingDay(getDraft().review!) === "2026-12-14");
await saveReview(flow);
saved = sent("transactions.import")[0].params;
check("IBAN, balance, day and currency are saved with the rows", saved.iban === "BG…5501" && JSON.stringify(saved.closing_balance) === '{"amount":1234.56,"date":"2026-12-14","currency":"EUR"}', saved.closing_balance);
check("a newer balance that stays is said", getDraft().saved?.balanceKept === true);

// One IBAN can hold several currencies (Revolut): the statement goes into its own currency's account, or stays where the user put it.
const LT = "LT…8901", pocket = (id: number, currency: string, iban: string | null = LT) => account(id, { name: currency, currency, iban });
const goes = async (accounts: Account[], to: string, over: Body) => {
  answers["import-extract"] = () => statement({ iban: LT, ...over });
  setDraft({ account: to });
  await chooseFiles([csv(`${Math.random()}.csv`)]);
  await readFiles({ ...flow, accounts });
  const { account: into, review } = getDraft();
  discardReview();
  return `${into}${review?.pickedByIban ? " by IBAN" : ""}`;
};
const eur = pocket(10, "EUR"), usd = pocket(11, "USD"), other = account(1);
for (const [name, accounts, to, over, want] of [
  ["the user's dollar account stays chosen", [eur, usd], "11", { currency: "USD" }, "11"],
  ["the IBAN and the currency find it", [other, eur, usd], "1", { currency: "USD" }, "11 by IBAN"],
  ["also from the account in euros, the last one used", [eur, usd], "10", { currency: "USD" }, "11 by IBAN"],
  ["a third currency can be a new account", [eur, usd], "new", { currency: "CHF" }, "new"],
  ["a dollar account that has no IBAN yet stays chosen", [eur, pocket(12, "USD", null)], "12", { currency: "USD" }, "12"],
  ["of two accounts for the same money, the user's", [eur, pocket(13, "EUR")], "13", { currency: "EUR" }, "13"],
  ["without a currency the user's choice counts", [eur, usd], "11", { currency: null }, "11"],
  ["and then the first with that IBAN", [other, eur, usd], "1", { currency: null }, "10 by IBAN"],
  ["a statement in leva is from the account that is in euros now", [other, pocket(14, "USD", "BG…5501"), pocket(15, "EUR", "BG…5501")], "1", { currency: "BGN", iban: "BG…5501" }, "15 by IBAN"],
  ["next to the connected account, statements go where the others are", [{ ...pocket(16, "EUR"), provider: "enable_banking" }, eur], "1", { currency: "EUR" }, "10 by IBAN"],
] as [string, Account[], string, Body, string][]) {
  const got = await goes(accounts, to, over);
  check(name, got === want, got);
}

await read({}, "1");
check("the next statement starts without a balance", getDraft().review?.closing === null);
await saveReview(flow);
check("and none is saved with it", !("closing_balance" in sent("transactions.import")[0].params), sent("transactions.import")[0].params);

await read({ closing_balance: { amount: 500, date: "2026-12-31" } }, "1");
discardReview();
await read({}, "1");
check("a discarded review leaves nothing behind", getDraft().review?.closing === null && getDraft().review?.closingDate === null);

await read({ closing_balance: { amount: -450, date: "2026-12-31" } }, "3");
await saveReview(flow);
check("what is owed on a card goes as a negative balance", (sent("transactions.import")[0].params.closing_balance as Body).amount === -450);
await read({}, "3");
setDraft({ review: { ...getDraft().review!, closing: "1,450.50" } }); // typed as "Amount owed", the field not left yet
await saveReview(flow);
check("also when it was typed", (sent("transactions.import")[0].params.closing_balance as Body).amount === -1450.5, sent("transactions.import")[0].params.closing_balance);
await read();
setDraft({ review: { ...getDraft().review!, closing: "12x" } });
calls.length = 0;
await saveReview(flow);
check("a balance that isn't a number stops the save", sent("transactions.import").length === 0);

answers["transactions.import_check"] = () => ({ existing: [0, 1, 2], likely: [] });
await read();
await saveReview(flow);
check("a statement with nothing new has nothing to save", sent("transactions.import").length === 0);
await read({ closing_balance: { amount: 500, date: "2026-12-31" } });
await saveReview(flow);
check("but it can still set the balance", (sent("transactions.import")[0]?.params.closing_balance as Body)?.amount === 500);
answers["transactions.import_check"] = () => ({ existing: [], likely: [] });

// --- Currencies -----------------------------------------------------------------------------------------------------
const lines = [{ date: "2026-12-01", amount: -10, description: "a" }, { date: "2026-12-02", amount: -20, description: "b", currency: "USD" }];
await read({ currency: "BGN", rows: lines }, "1");
await saveReview(flow);
check("an old statement in leva keeps its currency in a euro account", JSON.stringify((sent("transactions.import")[0].params.rows as Body[]).map((r) => r.currency)) === '["BGN","USD"]', sent("transactions.import")[0].params.rows);
setDraft({ newAccount: { bank: "DSK", name: "New", kind: "bank", currency: null } });
await read({ currency: "BGN", rows: lines }, "new");
await saveReview(flow);
check("a new account for it is in euros", (sent("transactions.import")[0].params.new_account as Body).currency === "EUR", sent("transactions.import")[0].params.new_account);
setDraft({ newAccount: { bank: "DSK", name: "New", kind: "bank", currency: null } });
await read({ currency: "USD", rows: lines }, "new");
await saveReview(flow);
check("another currency becomes the new account's", (sent("transactions.import")[0].params.new_account as Body).currency === "USD", sent("transactions.import")[0].params.new_account);
/** What a save sends as currencies: the new account's, the rows', the closing balance's. */
const currencies = async (over: Body, to: string, change?: () => void) => {
  setDraft({ newAccount: { bank: "DSK", name: "New", kind: "bank", currency: "EUR" } });
  await read({ closing_balance: { amount: 1955.83, date: "2025-11-30" }, rows: lines, ...over }, to);
  change?.();
  await saveReview(flow);
  const p = sent("transactions.import")[0].params;
  return [(p.new_account as Body)?.currency ?? "-", ...(p.rows as Body[]).map((r) => r.currency), (p.closing_balance as Body).currency].join(" ");
};
const said = async (name: string, got: Promise<string>, want: string) => check(name, await got === want, await got);
await said("a statement in leva stays in leva in a new account in euros", currencies({ currency: "BGN", rows: [{ ...lines[0], currency: "BGN" }, lines[1]] }, "new"), "EUR BGN USD BGN");
await said("the user can correct the currency that was read", currencies({ currency: "BGN" }, "new", () => patchReview({ amountsIn: "EUR" })), "EUR EUR USD EUR");
await said("also in an account that is there", currencies({ currency: "BGN" }, "1", () => patchReview({ amountsIn: "EUR" })), "- EUR USD EUR");
for (const written of ["лв.", "лева", "Lev", "bgn "]) await said(`"${written}" is leva`, currencies({ currency: written, rows: [{ ...lines[0], currency: "ЛВ" }, lines[1]] }, "1"), "- BGN USD BGN");
await said("the rows name the currency when the statement doesn't", currencies({ currency: null, rows: lines.map((l) => ({ ...l, currency: "BGN" })) }, "1"), "- BGN BGN BGN");
await said("one payment abroad doesn't name it", currencies({ currency: null }, "1"), "- EUR USD EUR");
check("then the review doesn't know it", (await read({ currency: null, rows: lines }, "1"), getDraft().review?.currency === null), getDraft().review?.currency);

// --- Warnings ---------------------------------------------------------------------------------------------------------
await read({ warnings: [{ code: "rows_missing", file: "a.csv", rows: 3, lines: 5 }] });
check("the reader's warnings reach the review", getDraft().review?.warnings[0]?.code === "rows_missing");

// --- Positions --------------------------------------------------------------------------------------------------------
const gone = { id: 7, symbol: "SOL", name: "Solana", asset_class: "crypto", quantity: 12, value_eur: 1860 };
answers["portfolio.import_check"] = () => ({ held: 3, positions: 1, missing: [gone], missing_eur: 1860 });
answers["portfolio.import_holdings"] = (p) => ({ ok: true, imported: 1, account_id: 5, removed: p.keep_missing ? [] : [gone] });
answers["import-extract"] = () => ({ platform: "Revolut", currency: "USD", rows: [{ symbol: "NVDA", name: "NVIDIA", asset_class: "stock", quantity: 5, avg_cost: 98.5, price: 132.1, currency: "USD" }] });
const positions = async () => { calls.length = 0; chooseKind("holdings"); setDraft({ platform: "Revolut" }); await chooseFiles([csv(`${Math.random()}.csv`)]); await readFiles(flow); };
await positions();
check("a positions file shows what would go", getDraft().review?.missing?.[0]?.symbol === "SOL", getDraft().review);
updateRow(0, { quantity: "2.5" } as Partial<HoldingRow>);
await saveReview(flow);
saved = sent("portfolio.import_holdings")[0].params;
check("saving takes it away and says so", saved.keep_missing === undefined && (saved.rows as Body[])[0].quantity === 2.5 && getDraft().saved?.removed?.[0] === "SOL", getDraft().saved);
await positions();
setDraft({ review: { ...getDraft().review!, keepMissing: true } });
await saveReview(flow);
check("unless the user keeps it", sent("portfolio.import_holdings")[0].params.keep_missing === true && !getDraft().saved?.removed?.length);
await positions();
answers["portfolio.import_check"] = () => ({ held: 4, positions: 1, missing: [gone, { ...gone, id: 8, symbol: "BTC" }], missing_eur: 90000 });
calls.length = 0;
await saveReview(flow);
check("what wasn't shown is never removed: the list is shown again first", sent("portfolio.import_holdings").length === 0 && getDraft().review?.missing?.length === 2 && !!getDraft().review?.problem);

done();
