import type { SelectHTMLAttributes } from "react";
import { NativeSelect } from "@/components/finance/ui";

/** The currencies with a daily rate to the euro (server/jobs.ts), the usual ones here first; the lev has a fixed one. */
const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "BGN", "RON", "PLN", "CZK", "HUF", "TRY", "SEK", "DKK", "NOK", "ISK", "AUD", "BRL", "CAD", "CNY",
  "HKD", "IDR", "ILS", "INR", "JPY", "KRW", "MXN", "MYR", "NZD", "PHP", "SGD", "THB", "ZAR"];

/** A currency by its code. One that isn't in the list (read from a file) is offered too. */
export function CurrencySelect({ value, ...props }: Omit<SelectHTMLAttributes<HTMLSelectElement>, "value"> & { value: string }) {
  return (
    <NativeSelect value={value} {...props}>
      {(CURRENCIES.includes(value) ? CURRENCIES : [value, ...CURRENCIES]).map((c) => <option key={c} value={c}>{c}</option>)}
    </NativeSelect>
  );
}
