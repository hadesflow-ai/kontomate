import { useState } from "react";
import { Briefcase, Loader2, Pencil, Plus, Receipt, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Category, PlanItem, PlanSummary } from "@/lib/finance-types";
import { FREQUENCY_LABEL, formatMoney } from "@/lib/format";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";
import { amountError, intError, inUnit, invalidProps, numText, parseNum } from "@/lib/validate";

type Kind = "income" | "expenses";

/** Income & expenses: the owner's own parameters — salary, side income, every fixed expense. */
const Plan = () => {
  const q = useFinance<PlanSummary>("plan.summary");
  const cats = useFinance<{ items: Category[] }>("categories.list");
  const [editing, setEditing] = useState<{ kind: Kind; item: Partial<PlanItem> } | null>(null);
  const notCounted = q.data ? [...q.data.income, ...q.data.expenses].filter((i) => i.is_active && i.monthly_eur === null).length : 0;

  return (
    <Page title={t("plan.title")} subtitle={t("plan.subtitle")}>
      {q.isLoading ? <LoadingRows rows={8} /> : q.error || !q.data ? <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel> : (
        <div className="space-y-4">
          <section className="rounded-md border border-border bg-card p-4 sm:p-5" aria-label={t("plan.monthlyBalance")}>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 md:grid-cols-2 lg:grid-cols-4">
              <Figure label={t("plan.incomeMonthly")} value={q.data.totals.income_monthly_eur} />
              <Figure label={t("plan.fixedExpenses")} value={-q.data.totals.expenses_monthly_eur} />
              <Figure label={t("plan.recurring")} value={-q.data.totals.investments_monthly_eur} />
              <Figure label={t("plan.free")} value={q.data.totals.free_monthly_eur} bold />
            </div>
            <p className="mt-3 text-xs text-muted-foreground">{notCounted > 0 && `${t("plan.notCounted", { count: notCounted })}. `}{t("plan.note")}</p>
          </section>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <ItemsPanel title={t("plan.income")} emptyTitle={t("plan.noIncome")} kind="income" items={q.data.income} icon={Briefcase}
              emptyText={t("plan.incomeEmpty")} onEdit={(item) => setEditing({ kind: "income", item })} />
            <ItemsPanel title={t("plan.fixedExpenses")} emptyTitle={t("plan.noExpenses")} kind="expenses" items={q.data.expenses} icon={Receipt}
              emptyText={t("plan.expensesEmpty")} onEdit={(item) => setEditing({ kind: "expenses", item })} />
          </div>
        </div>
      )}
      {editing && <ItemDialog kind={editing.kind} item={editing.item} categories={cats.data?.items ?? []} onClose={() => setEditing(null)} />}
    </Page>
  );
};

function Figure({ label, value, bold }: { label: string; value: number; bold?: boolean }) {
  return (
    <div>
      <p className="text-sm text-muted-foreground">{label}</p>
      <Money value={value} tone={bold ? "auto" : "none"} className={cn(bold ? "text-2xl" : "text-lg")} />
    </div>
  );
}

function ItemsPanel({ title, emptyTitle, kind, items, icon, emptyText, onEdit }: {
  title: string; emptyTitle: string; kind: Kind; items: PlanItem[]; icon: React.ElementType; emptyText: string; onEdit: (i: Partial<PlanItem>) => void;
}) {
  const del = useFinanceMutation(`${kind}.delete`);
  const { toast } = useToast();
  return (
    <Panel title={title} action={items.length > 0 && <Button size="sm" variant="outline" onClick={() => onEdit({ frequency: "monthly", currency: "EUR", is_active: true })}><Plus /> {t("common.add")}</Button>}>
      {items.length ? (
        <ul className="divide-y divide-border">
          {items.map((i) => (
            <li key={i.id} className={cn("flex items-center gap-3 py-2.5 text-sm", !i.is_active && "opacity-60")}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{i.name}{!i.is_active && <span className="ml-2 text-xs text-muted-foreground">{t("plan.paused")}</span>}</p>
                <p className="text-xs text-muted-foreground">
                  {formatMoney(i.amount, i.currency)} {FREQUENCY_LABEL[i.frequency]}{i.day_of_month ? t("plan.onDay", { day: i.day_of_month }) : ""}{i.category_name ? `, ${displayName(i.category_name)}` : ""}
                </p>
              </div>
              {i.monthly_eur === null
                ? <span className="text-right text-xs text-muted-foreground">{t("portfolio.noRate", { currency: i.currency })}</span>
                : <Money value={i.monthly_eur} className="text-right" />}
              <Button variant="ghost" size="icon" aria-label={t("plan.editItem", { name: i.name })} onClick={() => onEdit(i)}><Pencil className="h-4 w-4" /></Button>
              <ConfirmAction trigger={<Button variant="ghost" size="icon" aria-label={t("plan.deleteItem", { name: i.name })}><Trash2 className="h-4 w-4" /></Button>}
                title={t("plan.deleteTitle", { name: i.name })} description={t("plan.deleteText")} confirmLabel={t("common.delete")}
                onConfirm={() => del.mutate({ id: i.id }, { onSuccess: () => toast({ title: t("plan.deleted", { name: i.name }) }) })} />
            </li>
          ))}
        </ul>
      ) : <EmptyState icon={icon} title={emptyTitle} text={emptyText}
        action={<Button variant={kind === "income" ? "default" : "outline"} onClick={() => onEdit({ frequency: "monthly", currency: "EUR", is_active: true })}><Plus /> {t("common.add")}</Button>} />}
    </Panel>
  );
}

function ItemDialog({ kind, item, categories, onClose }: { kind: Kind; item: Partial<PlanItem>; categories: Category[]; onClose: () => void }) {
  const [f, setF] = useState({
    name: item.name ?? "", amount: item.amount !== undefined ? numText(item.amount) : "", currency: item.currency ?? "EUR",
    frequency: item.frequency ?? "monthly", day_of_month: item.day_of_month ? String(item.day_of_month) : "",
    category_id: item.category_id ? String(item.category_id) : "", is_active: item.is_active ?? true, note: item.note ?? "",
  });
  const save = useFinanceMutation(`${kind}.upsert`);
  const { toast } = useToast();
  const amountErr = amountError(f.amount, { positive: true }) ?? (item.amount && !f.amount.trim() && f.currency !== item.currency ? t("plan.newCurrencyAmount") : undefined);
  const dayErr = intError(f.day_of_month, 1, 31, "invalid_day");
  const valid = f.name.trim() && parseNum(f.amount) > 0 && !amountErr && !dayErr;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{item.id ? (kind === "income" ? t("plan.editIncome") : t("plan.editExpense")) : kind === "income" ? t("plan.newIncome") : t("plan.newExpense")}</DialogTitle>
          <DialogDescription>{t("plan.dialogText")}</DialogDescription>
        </DialogHeader>
        <form id="plan-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          save.mutate({
            id: item.id, name: f.name.trim(), amount: parseNum(f.amount), currency: f.currency, frequency: f.frequency,
            day_of_month: f.day_of_month || null, is_active: f.is_active, note: f.note.trim() || null,
            ...(kind === "expenses" ? { category_id: f.category_id || null } : {}),
          }, {
            onSuccess: () => { toast({ title: item.id ? t("plan.changesSaved") : t("plan.entryAdded") }); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="pl-name" label={t("plan.name")} required><Input id="pl-name" value={f.name} maxLength={100} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={kind === "income" ? t("plan.salaryPh") : t("plan.rentPh")} /></Field>
          <div className="grid grid-cols-3 gap-3">
            <Field id="pl-amount" label={t("plan.amount")} required className="col-span-2" error={amountErr}><NumberInput id="pl-amount" value={f.amount} {...invalidProps("pl-amount", amountErr)} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
            <Field id="pl-cur" label={t("plan.currency")}>
              <CurrencySelect id="pl-cur" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value, amount: inUnit(e.target.value, { n: item.amount, unit: item.currency }, f.amount) })} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field id="pl-freq" label={t("plan.frequency")}>
              <NativeSelect id="pl-freq" value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as PlanItem["frequency"] })}>
                {Object.entries(FREQUENCY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </NativeSelect>
            </Field>
            <Field id="pl-day" label={t("plan.dayOfMonth")} error={dayErr}><Input id="pl-day" type="number" min={1} max={31} value={f.day_of_month} {...invalidProps("pl-day", dayErr)} onChange={(e) => setF({ ...f, day_of_month: e.target.value })} /></Field>
          </div>
          {kind === "expenses" && (
            <Field id="pl-cat" label={t("accounts.category")}>
              <NativeSelect id="pl-cat" value={f.category_id} onChange={(e) => setF({ ...f, category_id: e.target.value })}>
                <option value="">{t("accounts.noCategory")}</option>
                {categories.filter((c) => c.kind === "expense" && (!c.is_archived || String(c.id) === String(item?.category_id ?? ""))).map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
              </NativeSelect>
            </Field>
          )}
          <Field id="pl-note" label={t("plan.note2")}><Input id="pl-note" value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={f.is_active} onCheckedChange={(v) => setF({ ...f, is_active: v })} aria-label={t("plan.active")} />
            {t("plan.activeText")}
          </label>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="plan-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{item.id ? t("plan.saveChanges") : t("common.add")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Plan;
