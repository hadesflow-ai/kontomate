import { formatMoney } from "@/lib/format";

/** The currencies a form offers (all have a daily exchange rate); one that is already stored stays selectable. */
export const currencyOptions = (current?: string | null): string[] =>
  [...new Set(["EUR", "BGN", "USD", "GBP", "CHF", "PLN", "RON", ...(current ? [current] : [])])];

/** What amounts add up to in each currency, the euros first: "€200.00 + $150.00". Amounts not known yet are left out. */
export function sumsByCurrency(items: { amount: number | null; currency: string }[]): string {
  const sums = new Map<string, number>();
  for (const { amount, currency } of items) {
    if (amount !== null) sums.set(currency, (sums.get(currency) ?? 0) + Number(amount));
  }
  return [...sums].sort(([a], [b]) => Number(b === "EUR") - Number(a === "EUR")).map(([currency, sum]) => formatMoney(sum, currency)).join(" + ");
}
