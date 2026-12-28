/**
 * What is masked before text goes to the user's AI provider, and what must survive it: every way of writing an
 * amount, next to every kind of neighbour, and the phone, card, IBAN and personal numbers around them.
 * Run: npm run test:server
 */
import { redact, shortNote } from "../ai/redact";
import { check, done } from "./harness";

const same = (name: string, lines: string[]) => {
  const bad = lines.filter((l) => redact(l) !== l).map((l) => `${l} → ${redact(l)}`);
  check(`${name} (${lines.length} lines)`, bad.length === 0, bad);
};
const becomes = (name: string, cases: [string, string][]) => {
  const bad = cases.filter(([a, b]) => redact(a) !== b).map(([a, b]) => `${a} → ${redact(a)} (expected ${b})`);
  check(`${name} (${cases.length} lines)`, bad.length === 0, bad);
};

// --- Amounts: every format in every context ----------------------------------------------------------------------
const NB = "\u00a0", NNB = "\u202f";
const FORMATS: Record<string, string[]> = {
  "English 5,000.00": ["5,000.00", "20,000.00", "1,234,567.89", "+2,500.00", "-700.00"],
  "space and point 5 000.00": ["5 000.00", "20 000.00", "1 234 567.89", "+2 500.00", "- 700.00"],
  "Bulgarian, Spanish, Polish 5 000,00": ["5 000,00", "20 000,00", "1 234 567,89", "+2 500,00", "-700,00"],
  "German, Italian, Romanian 5.000,00": ["5.000,00", "20.000,00", "1.234.567,89", "+2.500,00", "−700,00"],
  "no-break space 5 000,00": [`5${NB}000,00`, `20${NB}000,00`, `+2${NB}500,00`],
  "French narrow space 5 000,00": [`5${NNB}000,00`, `20${NNB}000,00`, `+2${NNB}500,00`],
  "Swiss 5'000.00": ["5'000.00", "20’000.00", "+2'500.00"],
  "not grouped": ["5000.00", "20000,00", "+2500.00", "+49500.00", "2500", "0.00"],
  "with a currency": ["€5,000.00", "5.000,00 €", "EUR 5 000,00", "+€2,500.00", "5 000.00 EUR", "5 000,00 лв."],
  "minus behind, in brackets": ["5.000,00-", "(5,000.00)"],
  "country codes by chance": ["+1 234.56", "+359 000.00", "+49 500.00", "+44 100.10", "+33 000,00", "+7 500,00"],
  "quantities of coins": ["0.0888123456", "0,00359881", "12.00359881234567", "0.8001014509"],
};
const CONTEXTS: ((a: string) => string)[] = [
  (a) => a,
  (a) => `RENT ${a} 12 345.67`,
  (a) => `15.12.2026 SALARY ${a} 2026-12-16`,
  (a) => `2026-01-15 ${a} 1.250,00 15/01/26 10:30`,
  (a) => `2026-01-15;"ACME 00123";${a};EUR;REF 0048123`,
  (a) => `${a}\t${a}\t${a}`,
  (a) => `{"date":"2026-12-25T10:00:00+02:00","amount":"${a}","id":1204}`,
  (a) => `Saldo: ${a}\n01.12.2026`,
];
for (const [name, amounts] of Object.entries(FORMATS)) same(`amounts, ${name}`, amounts.flatMap((a) => CONTEXTS.map((c) => c(a))));

same("dates, times and references", [
  "01.12.2026 02.12.2026", "2026-12-01 2026-12-02", "1/12/26 13:45:10", "20261201", "REF 20240115001", "FT24123ABCDEF", "ref 1234567890123456", "UTR 0012345678",
  "4 7110 0815", "Order 00 12 34", "ISIN IE00BK5BQT80 10 000.00", "P47D7", "RF18539007547034", "MCC 5411", "BIC UNCRBGSF", "10:00 11:00 12:00 13:00", "ДДС 20% 1 000,00",
  "1204567890", "epoch 1766649600000", "SEPA 123456789012", "Kaufland 0123", "MOBILE 12.99", "TEL 2026-12-25 9.99", "Phone 1 250.00 3 400.50",
]);

// --- Personal data ----------------------------------------------------------------------------------------------------
becomes("phone numbers", [
  ["+359 88 123 4567", "[phone]"], ["+359888123456", "[phone]"], ["+359 (2) 123 4567", "[phone]"], ["00359 88 123 4567", "[phone]"], ["0035988123456", "[phone]"],
  ["+49 171 1234567", "[phone]"], ["+49 (0)30 123456", "[phone]"], ["+33 1 23 45 67 89", "[phone]"], ["+33.1.23.45.67.89", "[phone]"], ["01 23 45 67 89", "[phone]"],
  ["01.23.45.67.89", "[phone]"], ["+34 612 345 678", "[phone]"], ["+39 333 123 4567", "[phone]"], ["+48 601 234 567", "[phone]"], ["+40 722 123 456", "[phone]"],
  ["+1 (555) 123-4567", "[phone]"], ["+44 20 7946 0958", "[phone]"], ["088 123 456", "[phone]"], ["0888 123 456", "[phone]"], ["0888123456", "[phone]"], ["0888/123-456", "[phone]"],
  ["0722 123 456", "[phone]"], ["тел. 02/1234567", "тел. [phone]"], ["Tel: 612 345 678", "Tel: [phone]"], ["тел 9876543", "тел [phone]"], ["GSM 30 123 45 67", "GSM [phone]"],
]);
becomes("a phone number goes, the amount beside it stays", [
  ["+359 88 123 4567 12.50", "[phone] 12.50"], ["+359 888 123 456 250.00", "[phone] 250.00"], ["+359 888 123 456 1 250.00", "[phone] 1 250.00"],
  ["+359881234567 1 250,00 лв.", "[phone] 1 250,00 лв."], ["0888 123 456 250.00", "[phone] 250.00"], ["0888 123 456 5 000.00 12 345.67", "[phone] 5 000.00 12 345.67"],
  ["+49 171 1234567 1 250.00", "[phone] 1 250.00"], ["+49 30 123 456 250,00", "[phone] 250,00"], ["+49 171 1234567 15.12.2026 9,99", "[phone] 15.12.2026 9,99"],
  ["Tel 612 345 678 250.00", "Tel [phone] 250.00"], ["01 23 45 67 89 50,00", "[phone] 50,00"], ["Плащане 0888123456;-25,00;EUR", "Плащане [phone];-25,00;EUR"],
  ["5 000.00 +359 88 123 4567", "5 000.00 [phone]"], ["2026-12-01,0888123456,250.00", "2026-12-01,[phone],250.00"],
]);
becomes("IBANs", [
  ["to BG80BNBG96611020345678 rent", "to BG…5678 rent"], ["BG80 BNBG 9661 1020 3456 78 TRANSFER", "BG…5678 TRANSFER"], ["IBAN:BG80BNBG96611020345678", "IBAN:BG…5678"],
  ["bg80 bnbg 9661 1020 3456 78", "BG…5678"], [`BG80${NB}BNBG${NB}9661${NB}1020${NB}3456${NB}78`, "BG…5678"], ["BG80BNBG96611020345678LIDL SOFIA", "BG…5678LIDL SOFIA"],
  ["DE89 3704 0044 0532 0130 00 5.000,00", "DE…3000 5.000,00"], ["FR1420041010050500013M02606 1 250,00", "FR…2606 1 250,00"], ["PL61109010140000071219812874;100,00", "PL…2874;100,00"],
  ["BG80 BNBG 9661 1020 3456 78 250.00 12 345.67", "BG…5678 250.00 12 345.67"], ["BG80BNBG96611020345679", "BG80BNBG96611020345679"],
]);
becomes("card numbers", [
  ["card 4111 1111 1111 1111 paid", "card ****1111 paid"], ["4111111111111111", "****1111"], ["4111-1111-1111-1111 12.50", "****1111 12.50"], ["3782 822463 10005", "****0005"],
  ["5555555555554444;-25,00", "****4444;-25,00"], ["2026-12-01,4111111111111111,250.00", "2026-12-01,****1111,250.00"], ["4111 11** **** 1111", "4111 11** **** 1111"],
]);
becomes("the Bulgarian personal number, by its date and check digit", [
  ["ЕГН 8001014501", "ЕГН [personal number]"], ["Ivan Ivanov 7523169263", "Ivan Ivanov [personal number]"], ["7523169263;250.00", "[personal number];250.00"],
  ["7523169264", "7523169264"], ["ЕГН: 7523169264", "ЕГН: [personal number]"], ["8013014501", "8013014501"], ["0.7523169263", "0.7523169263"], ["REF7523169263", "REF7523169263"],
]);
becomes("email", [["a.b@mail.bg, +359 88 123 4567", "[email], [phone]"]]);

const note = shortNote(`Provider said:\n  no\tfunds for BG80BNBG96611020345678 ${"x".repeat(500)}`);
check("a provider's message for the log: one line, masked, short", note.length === 200 && note.startsWith("Provider said: no funds for BG…5678 xxx") && !note.includes("\n"), note);
const big = Array.from({ length: 3000 }, (_, i) => `15.12.2026 SHOP ${i} +359 88 123 4567 -1 250.00 12 345.67`).join("\n");
const t = Date.now();
redact(big);
check("a long statement takes well under a second", Date.now() - t < 1000, Date.now() - t);
done();
