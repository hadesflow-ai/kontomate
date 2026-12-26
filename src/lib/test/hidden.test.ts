/** "Hide amounts" in stored text: replies, reports, notifications, bank texts. Run: npm run test:ui-lib hidden */
import { formatMoney, maskAmounts, setHideValues } from "@/lib/format";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { Markdown } from "@/components/finance/Markdown";
import { activate, check, done, inEveryLanguage } from "./setup";

await activate("en");
const hidden = (text: string) => { setHideValues(true); const out = maskAmounts(text); setHideValues(false); return out; };
const is = (text: string, expected: string) => check(`"${text}"`, hidden(text) === expected, hidden(text));

is("You spent €1,234.56 on food", "You spent **** on food");
is("Balance: EUR 1,234.56.", "Balance: ****.");
is("Rent £200.50, fee 200 GBP, CHF 500 left", "Rent ****, fee ****, **** left");
is("От 1 234,56 лв. остават −45,20 €", "От **** остават ****");
is("1.234,56 Kč / 12 500 Ft / 99 kr / US$ 5 / ₺1.250,00", "**** / **** / **** / **** / ****");
is("Около 1,2 млн. лв., or €1.2M, or 12k €", "Около ****, or ****, or ****");
is("You hold 0.5 BTC and 1,250.00 USDC", "You hold **** and ****");
is("1 250 евро, 300 euros, 20 leva", "****, ****, ****");
is("In 2026 500 € came in", "In 2026 **** came in");
is("5€/6€", "****/****");
// Markup stays in pairs, so the rest of the line keeps its look.
is("**1,234.56** € on **food**", "******** on **food**");
is("**1,234.56 €** on **food**", "******** on **food**");
{
  setHideValues(true);
  const html = renderToStaticMarkup(createElement(Markdown, { text: "**1,234.56** € on **food**, *5 €* on tea" }));
  setHideValues(false);
  check("a report's bold text stays the bold text", /<strong[^>]*>\*{4}<\/strong> on <strong[^>]*>food<\/strong>, <em>\*{4}<\/em> on tea/.test(html), html);
}
// No amounts of money.
for (const text of ["On 25.12.2026 at 12.30", "Up 12.5% in 2026", "3 goals, 1,250 steps", "5 shares of NVDA", "Eurostar 9031", "Kraken 2 and krill", ""]) is(text, text);
check("shown: the text as it is", maskAmounts("€1,234.56") === "€1,234.56");

// Whatever the app writes as money is found again in a text, in every language and currency.
await inEveryLanguage((lang) => {
  for (const currency of ["EUR", "BGN", "USD", "GBP", "CHF", "PLN", "RON", "CZK", "HUF", "TRY", "SEK", "DKK", "NOK", "ISK", "JPY", "CAD", "AUD", "BRL", "INR", "ILS", "KRW", "THB", "PHP", "MXN", "NZD", "HKD", "SGD", "CNY", "ZAR", "IDR", "MYR"]) {
    for (const n of [5, -45.2, 1234.56, 1234567.891]) {
      const money = formatMoney(n, currency, { sign: true });
      check(`${lang}: ${money}`, hidden(`x ${money}, y`) === "x ****, y", hidden(`x ${money}, y`));
    }
  }
});
done();
