// The value a new price alert starts with: 10% away from today's price, or a move of 5%.
import { numText, parseNum } from "@/lib/validate";

export type PriceAlertKind = "price_above" | "price_below" | "price_change_pct";

export function suggestedThreshold(kind: PriceAlertKind, price: number | null): string {
  if (kind === "price_change_pct") return "5";
  return price ? numText(Number((price * (kind === "price_below" ? 0.9 : 1.1)).toPrecision(4)), "quantity") : "";
}

/** The value after another kind is chosen: a price is not a percent, and a price typed by the user stays. */
export function thresholdFor(kind: PriceAlertKind, before: { kind: PriceAlertKind; value: string }, price: number | null): string {
  const pct = (k: PriceAlertKind) => k === "price_change_pct";
  const untouched = parseNum(before.value, "quantity") === parseNum(suggestedThreshold(before.kind, price), "quantity");
  return pct(kind) !== pct(before.kind) || untouched ? suggestedThreshold(kind, price) : before.value;
}
