import { useEffect, useState } from "react";
import { Search, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/finance/ui";
import { CategoryOptions } from "@/components/finance/CategoryOptions";
import type { Account, Category } from "@/lib/finance-types";
import { accountName, activeFilters, type Period, type TxFilters } from "@/lib/transactions";
import { dateError, invalidProps } from "@/lib/validate";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";

const PERIOD_LABELS: Record<Period, MessageKey> = {
  "30": "accounts.days30", "90": "accounts.days90", "365": "accounts.year", all: "accounts.allTime", custom: "accounts.ownRange",
};

/** Search and filters of the transactions list. On a phone the filters sit behind one button, which counts those in use. */
export function TransactionFilters({ filters: f, onChange, search, onSearch, accounts, categories, askDirection }: {
  filters: TxFilters; onChange: (change: Partial<TxFilters>) => void; search: string; onSearch: (text: string) => void;
  accounts: Account[]; categories: Category[]; askDirection: boolean;
}) {
  const [open, setOpen] = useState(false);
  const active = activeFilters(f);
  return (
    <div className="space-y-2 border-b border-border p-4 sm:p-5">
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input aria-label={t("accounts.search")} placeholder={t("accounts.searchPlaceholder")} className="pl-9" value={search} onChange={(e) => onSearch(e.target.value)} />
        </div>
        <Button variant="outline" className="h-11 shrink-0 sm:hidden" aria-expanded={open} aria-controls="tx-filters" onClick={() => setOpen(!open)}>
          <SlidersHorizontal /> {t("accounts.filter")}
          {active > 0 && <span className="stat-number rounded-full bg-secondary px-1.5 text-xs">{active}</span>}
        </Button>
      </div>
      <div id="tx-filters" className={cn("gap-2 sm:grid sm:grid-cols-2 lg:grid-cols-4", open ? "grid" : "hidden")}>
        <NativeSelect aria-label={t("accounts.period")} value={f.period} onChange={(e) => onChange({ period: e.target.value as Period })}>
          {(Object.keys(PERIOD_LABELS) as Period[]).map((p) => <option key={p} value={p}>{t(PERIOD_LABELS[p])}</option>)}
        </NativeSelect>
        <NativeSelect aria-label={t("accounts.account")} value={f.account} onChange={(e) => onChange({ account: e.target.value })}>
          <option value="">{t("accounts.allAccounts")}</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
        </NativeSelect>
        <NativeSelect aria-label={t("accounts.category")} value={f.category} onChange={(e) => onChange({ category: e.target.value })}>
          <option value="">{t("accounts.allCategories")}</option>
          <option value="none">{t("accounts.noCategory")}</option>
          <CategoryOptions categories={categories} chosen={f.category} />
        </NativeSelect>
        <NativeSelect aria-label={t("accounts.direction")} value={f.direction} onChange={(e) => onChange({ direction: e.target.value })}>
          <option value="">{t("accounts.allMovements")}</option>
          <option value="out">{t("common.expenses")}</option>
          <option value="in">{t("common.income")}</option>
          {(askDirection || f.direction === "unknown") && <option value="unknown">{t("accounts.unknownOption")}</option>}
        </NativeSelect>
        {f.period === "custom" && <OwnRange from={f.from} to={f.to} onChange={onChange} />}
      </div>
    </div>
  );
}

/** Two days. The list follows once both are whole dates in the right order. */
function OwnRange({ from, to, onChange }: { from: string; to: string; onChange: (change: Partial<TxFilters>) => void }) {
  const [own, setOwn] = useState({ from, to });
  useEffect(() => setOwn({ from, to }), [from, to]);
  const wrong = { from: dateError(own.from), to: dateError(own.to) ?? (own.from && own.to && own.to < own.from ? t("accounts.rangeOrder") : undefined) };
  const set = (change: Partial<typeof own>) => {
    const next = { ...own, ...change };
    setOwn(next);
    if (next.from && next.to && next.from <= next.to && !dateError(next.from) && !dateError(next.to)) onChange(next);
  };
  return (["from", "to"] as const).map((end) => (
    <div key={end} className={cn(end === "from" && "sm:col-start-1")}>
      <label className="flex items-center gap-2 text-sm">
        <span className="min-w-8 shrink-0 text-muted-foreground">{t(end === "from" ? "accounts.from" : "accounts.to")}</span>
        <Input type="date" min="1900-01-01" value={own[end]} {...invalidProps(`tx-${end}`, wrong[end])} onChange={(e) => set({ [end]: e.target.value })} />
      </label>
      {wrong[end] && <p id={`tx-${end}-error`} className="mt-1 text-xs text-destructive">{wrong[end]}</p>}
    </div>
  ));
}
