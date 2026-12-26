import { useState } from "react";
import { Link } from "react-router";
import { Archive, FileUp, Loader2, Plus, Tags, Trash2, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { BudgetMonth, Category } from "@/lib/finance-types";
import { currentPeriod, formatEur } from "@/lib/format";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, Field, LoadingRows, Money, MonthPicker, NativeSelect, Page, Panel, ProgressBar, QueryState, Stat } from "@/components/finance/ui";
import { IncomeExpenseBars } from "@/components/finance/charts";
import { SpendingHeatmap } from "@/components/finance/SpendingHeatmap";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";
import { amountError, invalidProps, numText, parseNum } from "@/lib/validate";

const Budget = () => {
  const [month, setMonth] = useState(currentPeriod());
  const q = useFinance<BudgetMonth>("budget.month", { month });

  return (
    <Page title={t("budget.title")} subtitle={t("budget.subtitle")} right={<MonthPicker value={month} onChange={setMonth} />}>
      <QueryState query={q} loading={<LoadingRows rows={8} />}>{(data) => <BudgetBody data={data} />}</QueryState>
    </Page>
  );
};

function BudgetBody({ data }: { data: BudgetMonth }) {
  const tot = data.totals;
  const expenseCats = data.categories.filter((c) => c.kind === "expense");
  const limited = expenseCats.filter((c) => c.budget_eur), unlimited = expenseCats.filter((c) => !c.budget_eur);
  const incomeCats = data.categories.filter((c) => c.kind === "income" && c.spent_eur !== 0);
  const left = tot.income_eur - tot.expenses_eur;
  const unvalued = data.unvalued.reduce((n, u) => n + u.count, 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("common.income")} value={<Money value={tot.income_eur} />} hint={data.plan?.income_monthly_eur ? t("budget.plan", { amount: formatEur(data.plan.income_monthly_eur) }) : undefined} />
        <Stat label={t("common.expenses")} value={<Money value={tot.expenses_eur} />} hint={tot.budget_eur ? t("budget.limits", { spent: formatEur(tot.limited_spent_eur), budget: formatEur(tot.budget_eur) }) : t("budget.noBudget")} />
        <Stat label={t("cashflow.surplus")} value={<Money value={left} tone="auto" />}
          hint={left > 0 && tot.income_eur > 0 ? t("budget.ofIncome", { pct: Math.round((left / tot.income_eur) * 100) }) : undefined} />
        <Stat label={t("budget.uncategorized")} value={<Money value={tot.uncategorized_eur} />}
          hint={tot.uncategorized_eur > 0 ? <Link to="/accounts" className="text-primary underline-offset-4 hover:underline">{t("budget.categorize")}</Link> : t("budget.allAssigned")} />
      </div>
      {unvalued > 0 && <p className="text-sm text-muted-foreground">{t("plan.notCounted", { count: unvalued })}</p>}

      <SpendingHeatmap month={data.period} daily={data.daily} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel title={t("budget.byCategory")} description={t("budget.byCategoryText")} action={<div className="flex gap-2"><ManageCategoriesDialog /><CategoryDialog /></div>}>
          {expenseCats.length ? (
            <div className="space-y-6">
              <BudgetGroup title={t("budget.withLimit")} total={`${formatEur(tot.limited_spent_eur)} / ${formatEur(tot.budget_eur)}`} cats={limited} />
              <BudgetGroup title={t("budget.withoutLimit")} total={formatEur(tot.unlimited_spent_eur)} cats={unlimited} />
            </div>
          ) : <EmptyState icon={Tags} title={t("budget.noCategories")} action={<CategoryDialog />} />}
        </Panel>
        <div className="space-y-4">
          <Panel title={t("budget.last6")}>
            <IncomeExpenseBars data={data.last_months} />
            <div className="mt-2 flex gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-success" aria-hidden />{t("common.income")}</span>
              <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-[hsl(var(--chart-1))]" aria-hidden />{t("common.expenses")}</span>
            </div>
          </Panel>
          <Panel title={t("budget.incomeByCategory")}>
            {incomeCats.length ? (
              <ul className="space-y-2 text-sm">
                {incomeCats.map((c) => (
                  <li key={c.id} className="flex justify-between gap-2"><span>{displayName(c.name)}</span><Money value={c.spent_eur} /></li>
                ))}
              </ul>
            ) : <EmptyState icon={Wallet} title={t("budget.noIncome")} text={t("budget.noIncomeText")}
              action={<Button asChild variant="outline"><Link to="/import?kind=transactions"><FileUp /> {t("import.statementCta")}</Link></Button>} />}
          </Panel>
          <RulesPanel />
        </div>
      </div>
    </div>
  );
}

/** Categories with a limit, or without one: spending without a limit never counts against the limits. */
function BudgetGroup({ title, total, cats }: { title: string; total: string; cats: BudgetMonth["categories"] }) {
  if (!cats.length) return null;
  return (
    <section>
      <div className="mb-3 flex items-baseline justify-between gap-3 border-b border-border pb-1.5 text-sm">
        <h3 className="font-semibold">{title}</h3>
        <span className="stat-number pr-1 text-muted-foreground">{total}</span>
      </div>
      <ul className="space-y-4">{cats.map((c) => <BudgetRow key={c.id} cat={c} />)}</ul>
    </section>
  );
}

function BudgetRow({ cat }: { cat: BudgetMonth["categories"][number] }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(cat.budget_eur ? numText(cat.budget_eur) : "");
  const save = useFinanceMutation("categories.upsert");
  const { toast } = useToast();
  const over = cat.budget_eur ? cat.spent_eur > cat.budget_eur : false;
  const valueErr = amountError(value);

  return (
    <li>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium">{displayName(cat.name)} <span className="text-xs font-normal text-muted-foreground">({cat.count})</span></span>
        {editing ? (
          <form className="grid justify-items-end gap-1" onSubmit={(e) => {
            e.preventDefault();
            if (valueErr) return;
            save.mutate({ id: cat.id, monthly_budget: value.trim() ? parseNum(value) : null }, {
              onSuccess: () => { setEditing(false); toast({ title: t("budget.limitSaved", { name: displayName(cat.name) }) }); },
              onError: (err) => toast({ title: t("budget.limitNotSaved"), description: err.message, variant: "destructive" }),
            });
          }}>
            <div className="flex items-center gap-2">
              <NumberInput aria-label={t("budget.limitFor", { name: displayName(cat.name) })} className="h-8 w-24" value={value} {...invalidProps(`limit-${cat.id}`, valueErr)} onChange={(e) => setValue(e.target.value)} autoFocus placeholder={t("budget.none")} />
              <Button size="sm" type="submit" className="h-8" disabled={save.isPending || !!valueErr}>{t("common.save")}</Button>
              <Button size="sm" type="button" variant="ghost" className="h-8" onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
            </div>
            {valueErr && <p id={`limit-${cat.id}-error`} className="text-xs text-destructive">{valueErr}</p>}
          </form>
        ) : (
          <button type="button" onClick={() => setEditing(true)} className="tap-target rounded px-1 stat-number text-right hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {/* More came back than was spent: a refund, not negative spending. */}
            <span className={cn(over && "text-destructive")}>{cat.spent_eur < 0 ? t("budget.refunded", { amount: formatEur(-cat.spent_eur) }) : formatEur(cat.spent_eur)}</span>
            <span className="text-muted-foreground"> / {cat.budget_eur ? formatEur(cat.budget_eur) : t("budget.noLimit")}</span>
          </button>
        )}
      </div>
      {cat.budget_eur ? <ProgressBar className="mt-1.5" value={Math.max(cat.spent_eur, 0)} max={cat.budget_eur} label={t("budget.used", { name: displayName(cat.name) })} /> : null}
      {over && <p className="mt-1 text-xs text-destructive">{t("budget.over", { amount: formatEur(cat.spent_eur - (cat.budget_eur ?? 0)) })}</p>}
    </li>
  );
}

/** Turn off the categories you don't use: they disappear from every category list and from the AI's choices. */
function ManageCategoriesDialog() {
  const [open, setOpen] = useState(false);
  const q = useFinance<{ items: Category[] }>("categories.list", {}, { enabled: open });
  const archive = useFinanceMutation("categories.archive");
  const { toast } = useToast();
  const items = q.data?.items ?? [];
  const archivedCount = items.filter((c) => c.is_archived).length;
  const groups: { kind: Category["kind"]; title: string }[] = [
    { kind: "expense", title: t("budget.groupExpense") }, { kind: "income", title: t("budget.groupIncome") }, { kind: "transfer", title: t("budget.groupTransfer") },
  ];
  const toggle = (c: Category, inUse: boolean) => archive.mutate({ id: c.id, archived: !inUse }, {
    onSuccess: () => toast({ title: inUse ? t("budget.categoryRestored", { name: displayName(c.name) }) : t("budget.categoryArchived", { name: displayName(c.name) }) }),
    onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm" variant="ghost"><Archive /> {t("budget.manage")}</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("budget.manageTitle")}</DialogTitle>
          <DialogDescription>{t("budget.manageText")}</DialogDescription>
        </DialogHeader>
        <QueryState query={q} loading={<LoadingRows rows={6} />}>{() => (
          <div className="space-y-4">
            {archivedCount > 0 && <p className="text-sm text-muted-foreground">{t("budget.archivedCount", { count: archivedCount })}</p>}
            {groups.map((g) => {
              const list = items.filter((c) => c.kind === g.kind).sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
              if (!list.length) return null;
              return (
                <section key={g.kind}>
                  <h3 className="mb-1 text-sm font-semibold">{g.title}</h3>
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {list.map((c) => (
                      <li key={c.id} className="flex items-center gap-3 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <p className={cn("truncate text-sm", c.is_archived && "text-muted-foreground line-through")}>{displayName(c.name)}</p>
                          <p className="text-xs text-muted-foreground">{t("budget.txCount", { count: c.tx_count })}</p>
                        </div>
                        <Switch checked={!c.is_archived} disabled={archive.isPending} onCheckedChange={(v) => toggle(c, v)}
                          aria-label={t("budget.inUseFor", { name: displayName(c.name) })} />
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}</QueryState>
        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>{t("common.close")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CategoryDialog() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState("expense");
  const [budget, setBudget] = useState("");
  const save = useFinanceMutation("categories.upsert");
  const { toast } = useToast();
  const budgetErr = amountError(budget);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm" variant="outline"><Plus /> {t("budget.category")}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("budget.newCategory")}</DialogTitle>
          <DialogDescription>{t("budget.newCategoryText")}</DialogDescription>
        </DialogHeader>
        <form id="cat-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (budgetErr) return;
          save.mutate({ name: name.trim(), kind, monthly_budget: budget.trim() ? parseNum(budget) : null }, {
            onSuccess: () => { toast({ title: t("budget.categoryAdded", { name }) }); setOpen(false); setName(""); setBudget(""); },
            onError: (err) => toast({ title: t("budget.categoryNotAdded"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="cat-name" label={t("budget.name")} required><Input id="cat-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="cat-kind" label={t("budget.kind")}>
              <NativeSelect id="cat-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="expense">{t("accounts.expense")}</option><option value="income">{t("accounts.incomeOne")}</option><option value="transfer">{t("budget.kindTransfer")}</option>
              </NativeSelect>
            </Field>
            <Field id="cat-budget" label={t("budget.monthlyLimit")} error={budgetErr}><NumberInput id="cat-budget" value={budget} {...invalidProps("cat-budget", budgetErr)} onChange={(e) => setBudget(e.target.value)} /></Field>
          </div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="cat-form" disabled={!name.trim() || !!budgetErr || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("budget.addCategory")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RulesPanel() {
  const q = useFinance<{ items: { id: number; pattern: string; category_name: string }[] }>("rules.list");
  const del = useFinanceMutation("rules.delete");
  const { toast } = useToast();
  return (
    <Panel title={t("budget.rules")} description={t("budget.rulesText")}>
      <QueryState query={q} loading={<LoadingRows rows={2} />} isEmpty={(d) => !d.items.length} empty={<p className="text-sm text-muted-foreground">{t("budget.noRules")}</p>}>{(data) => (
        <ul className="divide-y divide-border text-sm">
          {data.items.map((r) => (
            <li key={r.id} className="flex items-center gap-2 py-2">
              <span className="min-w-0 flex-1 truncate">„{r.pattern}“ → {displayName(r.category_name)}</span>
              <ConfirmAction trigger={<Button variant="ghost" size="icon" aria-label={t("budget.deleteRuleFor", { pattern: r.pattern })}><Trash2 className="h-4 w-4" /></Button>}
                title={t("budget.deleteRuleTitle")} description={t("budget.deleteRuleText")}
                confirmLabel={t("budget.deleteRule")} onConfirm={() => del.mutate({ id: r.id }, { onSuccess: () => toast({ title: t("budget.ruleDeleted") }) })} />
            </li>
          ))}
        </ul>
      )}</QueryState>
    </Panel>
  );
}

export default Budget;
