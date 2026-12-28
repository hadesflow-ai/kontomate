import type { SelectHTMLAttributes } from "react";
import { NativeSelect } from "@/components/finance/ui";

/** The currencies with a daily rate to the euro (server/jobs.ts), the usual ones here first. */
const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "RON", "PLN", "CZK", "HUF", "TRY", "SEK", "DKK", "NOK", "ISK", "AUD", "BRL", "CAD", "CNY",
  "HKD", "IDR", "ILS", "INR", "JPY", "KRW", "MXN", "MYR", "NZD", "PHP", "SGD", "THB", "ZAR"];

/** A currency by its code. One that isn't in the list is offered too: the current one, and the one `read` from a file. */
export function CurrencySelect({ value, read, ...props }: Omit<SelectHTMLAttributes<HTMLSelectElement>, "value"> & { value: string; read?: string | null }) {
  return (
    <NativeSelect value={value} {...props}>
      {[...new Set([read || value, value].filter((c) => !CURRENCIES.includes(c))), ...CURRENCIES].map((c) => <option key={c} value={c}>{c}</option>)}
    </NativeSelect>
  );
}
