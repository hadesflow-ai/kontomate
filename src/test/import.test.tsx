// The Import page: what a statement under review says about its currency, and what can be started when.
import { setDraft, type Draft, type NewAccount } from "@/lib/import-draft";
import type { Review } from "@/lib/import-review";
import type { Account } from "@/lib/finance-types";
import { activate, check, done, inEveryLanguage } from "@/lib/test/setup";
import Import from "@/pages/Import";
import { pageHtml, pageText } from "./pages";

(globalThis as Record<string, unknown>).localStorage ??= { getItem: () => null };
const accounts = [{ id: 1, name: "Current", platform: "Postbank", provider: "import", kind: "bank", currency: "EUR", iban: null, balance: 10 }] as Account[];
const page = () => pageText(<Import />, [["accounts.list", { items: accounts }]], "/import");
const euros: NewAccount = { bank: "DSK Bank", name: "Current", kind: "bank", currency: "EUR" };
const statement: Review = { kind: "transactions", rows: [{ date: "2025-11-20", amount: 3911.66, description: "Salary" }], sources: [{ sha256: "1", name: "nov.pdf", rows: 1 }], note: null, warnings: [], failed: [],
  iban: null, period: null, currency: "BGN", pickedByIban: false, amountsIn: null, closing: 1955.83, closingDate: "2025-11-30", keepMissing: false, problem: null };
const review = (over: Partial<Review>, account = "new", newAccount = euros) => { setDraft({ kind: "transactions", account, newAccount, review: { ...statement, ...over } }); return page(); };
const has = (name: string, text: string, ...parts: string[]) => check(name, parts.every((p) => text.includes(p)), parts.filter((p) => !text.includes(p)).join("; ") || text);
const hasNot = (name: string, text: string, ...parts: string[]) => check(name, !parts.some((p) => text.includes(p)), parts.filter((p) => text.includes(p)).join("; "));

await activate("en");
const LEVA = "The statement is in leva and the account is in euros. KontoMate converts the amounts to euros", RIGHT = "Check that you picked the right account.", IN = "The amounts are in";
has("a new account in euros says that leva are converted", review({}), LEVA, IN, "BGN 3,911.66");
has("so does an account that is there", review({}, "1"), LEVA, IN, "BGN 3,911.66");
has("a new one is in euros, whatever the statement is in", review({}, "new", { ...euros, currency: null }), LEVA, IN, "BGN 3,911.66");
hasNot("a new account that takes the statement's currency has nothing to say", review({ currency: "USD" }, "new", { ...euros, currency: null }), IN);
hasNot("nor does a statement in the account's currency", review({ currency: "EUR" }), IN);
has("another currency is named by its code", review({ currency: "USD" }), "The statement is in USD and the account is in EUR. KontoMate converts the amounts to EUR.");
hasNot("a new account wasn't picked from the list", review({ currency: "USD" }), RIGHT);
has("one that was is worth a look", review({ currency: "USD" }, "1"), RIGHT);
has("a corrected currency is said, and can be changed back", review({ amountsIn: "EUR" }), "The statement says BGN, you chose EUR.", IN, "€3,911.66");
// Leva are offered where the file was read so, also to change back to; no account can be in them.
const leva = (over: Partial<Review>) => { review(over); return [...pageHtml(<Import />, [["accounts.list", { items: accounts }]], "/import").matchAll(/<select\b(?:(?!<\/select>).)*value="BGN"/gs)].map((m) => /id="im-new-cur"/.test(m[0]) ? "account" : "statement"); };
check("a statement in leva can be corrected", leva({}).join() === "statement", leva({}));
check("and the correction taken back", leva({ amountsIn: "EUR" }).join() === "statement", leva({ amountsIn: "EUR" }));
check("no other statement can be in leva", !leva({ currency: "USD" }).length && !leva({ currency: null, amountsIn: "USD" }).length, [leva({ currency: "USD" }), leva({ currency: null, amountsIn: "USD" })]);
// A Bulgarian statement of 2025 that was read as euros may be wrong about it.
const OLD = "from before 2026, when most accounts in Bulgaria were in leva", BG = "BG…5501";
has("a Bulgarian statement of 2025 in euros asks", review({ currency: "EUR", iban: BG }), OLD, IN, "€3,911.66");
check("it can be set to leva", leva({ currency: "EUR", iban: BG }).join() === "statement", leva({ currency: "EUR", iban: BG }));
has("then its amounts are converted", review({ currency: "EUR", iban: BG, amountsIn: "BGN" }), LEVA, IN, "BGN 3,911.66");
check("also where no currency was read", leva({ currency: null, iban: BG }).join() === "statement", leva({ currency: null, iban: BG }));
hasNot("one of 2026 has nothing to ask", review({ currency: "EUR", iban: BG, period: { from: "2026-01-01", to: "2026-01-31" } }), IN);
hasNot("nor has one from another country", review({ currency: "EUR", iban: "DE…5501" }), IN);
has("a currency that couldn't be read is asked for", review({ currency: null }, "1"), "The statement doesn't say which currency it is in.", IN, "€3,911.66");
await inEveryLanguage((lang) => check(`in ${lang}, leva and the fixed rate are said in words`, /1[.,]95583/.test(review({}))));

// While a file is read or saved, no button of the overview may start another import: the file would go there.
await activate("en");
const overview = { accounts: [{ id: 1, bank: "Postbank", name: "Current", kind: "bank", currency: "EUR", balance: 10, transactions: 1, first_date: null, last_date: "2026-12-01", files: 1 }],
  platforms: [{ id: 2, platform: "Kraken", name: "Kraken", portfolio: true, positions: 1, value_eur: 5, imported_at: "2026-12-01" }],
  purchases: [{ platform: "Tavex", lots: 1, last_bought: "2026-12-01", total_eur: 90 }], history: [] };
const starts = (over: Partial<Draft>) => {
  setDraft({ reading: null, saving: false, review: null, ...over });
  const html = pageHtml(<Import />, [["accounts.list", { items: accounts }], ["imports.overview", overview]], "/import");
  return [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].filter((m) => /Import statement|Update positions|Import invoices/.test(m[2])).map((m) => / disabled=""/.test(m[1]));
};
check("the overview starts imports", starts({}).join() === "false,false,false", starts({}));
check("not while a file is read", starts({ reading: { done: 0, total: 1 } }).join() === "true,true,true", starts({ reading: { done: 0, total: 1 } }));
check("nor while one is saved", starts({ saving: true }).join() === "true,true,true", starts({ saving: true }));

done();
