/**
 * Typed numbers: what each language's user means by a text, and that every number the app shows or puts into a field
 * is read back as the same number. Run: npm run test:ui
 */
import { formatMoney, formatNumber } from "@/lib/format";
import { amountError, numText, parseNum, quantityError, tidyNumber, type NumberKind } from "@/lib/validate";
import { activate, check, done, inEveryLanguage } from "./setup";

const reads = (cases: [string, number][], kind?: NumberKind) =>
  cases.filter(([text, n]) => !Object.is(parseNum(text, kind), n)).map(([text, n]) => `"${text}" → ${parseNum(text, kind)} (expected ${n})`);

// --- What the app shows ------------------------------------------------------------------------------------------
const AMOUNTS = [0, 0.05, 1, 12.5, 100, 999.99, 1000, 1234, 1234.5, 10000, 98765.43, 1234567.89, 1e12, -0.99, -45.5, -1234.56, -1000000];
const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "PLN", "RON", "CZK", "HUF", "SEK", "DKK", "TRY", "RSD", "MKD", "UAH", "JPY", "USDT", "USDC"];
const NUMBERS = [0.00000012, 0.001, 0.125, 0.5, 1.234, 10.001, 12.5, 100, 999.999, 1000, 1234, 1234.567, 12345.678, 1234567.891, 5000000];
await inEveryLanguage((lang) => {
  const money = AMOUNTS.flatMap((n) => CURRENCIES.flatMap((c) => [[formatMoney(n, c), n], [formatMoney(n, c, { sign: true }), n]] as [string, number][]));
  check(`${lang}: money as shown is read back`, reads(money).length === 0, reads(money));
  const numbers = NUMBERS.map((n) => [formatNumber(n), n] as [string, number]);
  check(`${lang}: quantities as shown are read back`, reads(numbers, "quantity").length === 0, reads(numbers, "quantity"));
  for (const kind of ["money", "quantity"] as const) {
    const fields = [...AMOUNTS, ...NUMBERS].flatMap((n) => [[numText(n, kind), n], [tidyNumber(numText(n, kind), kind), n]] as [string, number][]);
    check(`${lang}: a number put into a ${kind} field is read back`, reads(fields, kind).length === 0, reads(fields, kind));
  }
});

// --- What people type, the same in every language -----------------------------------------------------------------
const CLEAR: [string, number][] = [
  ["2.5", 2.5], ["2,5", 2.5], ["215.50", 215.5], ["215,50", 215.5], ["0.05", 0.05], ["0,05", 0.05], ["12.3456", 12.3456], [".5", 0.5], [",5", 0.5], ["5.", 5], [" 12 ", 12],
  ["-45.50", -45.5], ["-45,50", -45.5], ["−45,50", -45.5], ["- 45,50", -45.5], ["+45.50", 45.5],
  ["1,234.56", 1234.56], ["1.234,56", 1234.56], ["1 234,56", 1234.56], ["1 234.56", 1234.56], ["1'234.56", 1234.56], ["1’234,56", 1234.56], ["1\u00a0234,56", 1234.56], ["1\u202f234,56", 1234.56],
  ["1 234", 1234], ["12 345 678", 12345678], ["1,234,567", 1234567], ["1.234.567", 1234567], ["1.234.567,89", 1234567.89], ["1,234,567.89", 1234567.89], ["-1,234,567.8", -1234567.8],
  // Three digits behind the only mark, but it can't group: too many digits before it, a leading zero, or spaces group.
  ["1234.567", 1234.567], ["1234,567", 1234.567], ["0.125", 0.125], ["0,125", 0.125], ["12 345,678", 12345.678],
  ["€1,234.56", 1234.56], ["1.234,56 €", 1234.56], ["-€5", -5], ["€ -5", -5], ["50 €", 50], ["50 EUR", 50], ["EUR 50", 50], ["50 euro", 50], ["50 евро", 50], ["1 500,00 zł", 1500],
  ["1e-7", 1e-7], ["1.5e3", 1500],
];
const REFUSED = ["", " ", ".", "-", "€", "abc", "1,23,456", "1.2.3", "12 34", "1 23,5", "1,234.56.78", "1.234,567,890", "1,234 567", "--5", "-€-5", "10O", "1o0", "5k", "1,5 млн", "3 mil", "12-34", "5 €€", "1/2",
  "100 лв.", "100лв", "100 лева", "100 BGN", "BGN 100", "100 LEV", "100 LEVA"]; // no leva any more: 100 of them aren't 100 euros
await inEveryLanguage((lang) => {
  for (const kind of ["money", "quantity"] as const) {
    check(`${lang}: typed ${kind}`, reads(CLEAR, kind).length === 0, reads(CLEAR, kind));
    const taken = REFUSED.filter((text) => !Number.isNaN(parseNum(text, kind)));
    check(`${lang}: not a ${kind}`, taken.length === 0, taken);
  }
});

// --- One mark with three digits behind it: thousands or decimals, by the language and what the field holds ----------
const COMMA = { money: 1.234, quantity: 1.234 }, POINT = { money: 1234, quantity: 1234 }, POINT_UNUSED = { money: 1234, quantity: 1.234 };
const EITHER: Record<string, { "1,234": typeof COMMA; "1.234": typeof COMMA }> = {
  en: { "1,234": { money: 1234, quantity: 1234 }, "1.234": { money: 1.234, quantity: 1.234 } },
  de: { "1,234": COMMA, "1.234": POINT }, es: { "1,234": COMMA, "1.234": POINT }, it: { "1,234": COMMA, "1.234": POINT }, ro: { "1,234": COMMA, "1.234": POINT },
  bg: { "1,234": COMMA, "1.234": POINT_UNUSED }, fr: { "1,234": COMMA, "1.234": POINT_UNUSED }, pl: { "1,234": COMMA, "1.234": POINT_UNUSED },
};
await inEveryLanguage((lang) => {
  for (const [text, by] of Object.entries(EITHER[lang])) {
    for (const kind of ["money", "quantity"] as const) {
      const cases: [string, number][] = [[text, by[kind]], [`-${text}`, -by[kind]], [`${text} €`, by[kind]]];
      check(`${lang}: ${text} as ${kind} is ${by[kind]}`, reads(cases, kind).length === 0, reads(cases, kind));
    }
  }
});

// --- Leaving a field shows the number as it was understood, never as a text that could mean two numbers ---------------
const tidy = (cases: [string, string][], kind: NumberKind) => cases.filter(([a, b]) => tidyNumber(a, kind) !== b).map(([a, b]) => `"${a}" → "${tidyNumber(a, kind)}" (expected "${b}")`);
await activate("en");
let got = tidy([["1,234", "1,234.00"], ["1.234", "1.2340"], ["5", "5.00"], ["-45,5", "-45.50"], ["", ""], ["abc", "abc"], ["1,2,3", "1,2,3"]], "money");
check("en: money after leaving the field", got.length === 0, got);
got = tidy([["1,234", "1234"], ["1.234", "1.234"], ["2,50", "2.5"], ["0.12345678", "0.12345678"]], "quantity");
check("en: a quantity after leaving the field", got.length === 0, got);
await activate("bg");
got = tidy([["1.234", "1\u00a0234,00"], ["1,234", "1,2340"], ["10000", "10\u00a0000,00"], ["12.5", "12,50"]], "money");
check("bg: money after leaving the field", got.length === 0, got);
got = tidy([["1.234", "1,234"], ["10 000", "10000"]], "quantity");
check("bg: a quantity after leaving the field", got.length === 0, got);
await activate("de");
got = tidy([["1.234", "1.234,00"], ["1,234", "1,2340"], ["10.000", "10.000,00"]], "money");
check("de: money after leaving the field", got.length === 0, got);
got = tidy([["1.234", "1234"], ["1,234", "1,234"]], "quantity");
check("de: a quantity after leaving the field", got.length === 0, got);

// --- The errors under a field read the number the same way -----------------------------------------------------------
await activate("en");
const none = [amountError("1,234.50"), amountError("-5", { negative: true }), amountError(-5, { negative: true }), amountError(""), amountError(null), amountError(12.5), quantityError("0.5"), quantityError(3)];
check("no error for what can be read", none.every((e) => e === undefined), none);
const some = [amountError("1.2.3"), amountError("-5"), amountError(-5), amountError("0", { positive: true }), amountError(NaN), amountError("1,000,000,000,001"), quantityError("0"), quantityError("-1"), quantityError(NaN), quantityError("abc")];
check("an error for what can't", some.every((e) => typeof e === "string" && e.length > 5), some);

done();
