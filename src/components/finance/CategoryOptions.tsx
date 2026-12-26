import type { Category } from "@/lib/finance-types";
import { displayName } from "@/lib/seed-names";
import { t } from "@/i18n";

const GROUPS = { expense: "common.expenses", income: "common.income", transfer: "budget.groupTransfer" } as const;

/** The categories as options of a select, grouped by kind with the likely kind first. An archived one is left out unless it is chosen. */
export function CategoryOptions({ categories, first = "expense", chosen }: { categories: Category[]; first?: "expense" | "income"; chosen?: string | number | null }) {
  const kinds = first === "income" ? (["income", "expense", "transfer"] as const) : (["expense", "income", "transfer"] as const);
  return (
    <>
      {kinds.map((kind) => {
        const own = categories.filter((c) => c.kind === kind && (!c.is_archived || String(c.id) === String(chosen ?? "")));
        return own.length > 0 && (
          <optgroup key={kind} label={t(GROUPS[kind])}>
            {own.map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
          </optgroup>
        );
      })}
    </>
  );
}
