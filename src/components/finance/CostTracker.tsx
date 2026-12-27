import { useState, type ComponentType } from "react";
import { Link } from "react-router";
import { BellRing, CheckCircle2, Landmark, Loader2, Pencil, Plus, Sparkles, Trash2, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import { currentPeriod, formatDate, formatMoney, formatMonthName, formatNumber, todayIso } from "@/lib/format";
import { usePrivacy } from "@/lib/privacy";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel, Stat } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";
import { amountError, dateError, intError, invalidProps, MAX_ODOMETER, numText, parseNum } from "@/lib/validate";

/**
 * One page for things that cost money every month: a car, a home. Each item has costs (bank payments
 * the categoriser marked, or typed in), optional income (rent received), a monthly budget and date
 * reminders. The Car and Property pages pass their API, kinds, texts (`ns.*` keys) and item dialog.
 */
export interface TrackedItem {
  id: number; name: string; monthly_budget: number | null; currency: string; is_default: boolean; is_active: boolean; note: string | null;
  month_total: number; year_total: number;
  next_reminder: { id: number; kind: string; title: string | null; due_date: string } | null;
  [extra: string]: unknown;
}
interface Cost { id: number; kind: string; spent_at: string; amount: number; currency: string; odometer?: number | null; note: string | null; transaction_id: number | null; bank_text: string | null }
interface Reminder { id: number; kind: string; title: string | null; due_date: string; every_months: number | null; remind_days_before: number; amount: number | null; is_active: boolean; last_done: string | null }
interface Overview {
  item: TrackedItem; year: number; year_total: number; year_income?: number; months_counted: number; avg_month: number | null; avg_net?: number | null; years: number[];
  months: { period: string; total: number; income?: number; by_kind: Record<string, number> }[];
  by_kind: { kind: string; total: number; count: number }[];
  costs: Cost[]; reminders: Reminder[]; last_odometer?: number | null;
}

export interface ItemDialogProps { item: Partial<TrackedItem>; onClose: () => void; onSaved: (id: number) => void }

export interface TrackerConfig {
  /** Translation namespace: `${ns}.title`, `${ns}.kind.<kind>`… */
  ns: "car" | "property";
  /** api.finance domain: `${api}.list`, `${api}.overview`… */
  api: "vehicles" | "properties";
  idKey: "vehicle_id" | "property_id";
  kinds: readonly string[];
  /** Kinds that are money received (shown as income, not cost). */
  incomeKinds?: readonly string[];
  /** Kinds that make no sense as a reminder (fuel). */
  noReminderKinds?: readonly string[];
  defaultCostKind: string;
  defaultReminder: { kind: string; every_months: number | null };
  icon: LucideIcon;
  /** The line under the item's name (plate and model, address…). */
  describe: (item: TrackedItem) => string;
  ItemDialog: ComponentType<ItemDialogProps>;
  /** Cars: an odometer field on costs. */
  odometer?: boolean;
}

export function CostTracker({ cfg }: { cfg: TrackerConfig }) {
  const tk = (key: string, params?: Record<string, string | number>) => t(`${cfg.ns}.${key}` as MessageKey, params);
  const list = useFinance<{ items: TrackedItem[] }>(`${cfg.api}.list`);
  const items = list.data?.items ?? [];
  const [selected, setSelected] = useState<number | null>(null);
  const [editingItem, setEditingItem] = useState<Partial<TrackedItem> | null>(null);
  const [editingCost, setEditingCost] = useState<Partial<Cost> | null>(null);
  // The first until one is chosen; a new one is chosen before the list has it.
  const item = items.find((c) => c.id === selected) ?? items[0];
  const Icon = cfg.icon;
  const blank = { currency: "EUR", is_active: true };

  return (
    <Page title={tk("title")} subtitle={tk("subtitle")} wide
      right={item && (
        // The two buttons go below each other where the window is too narrow for both.
        <div className="flex max-w-[calc(100vw-1.5rem)] flex-wrap justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => setEditingItem(blank)}><Plus /> {tk("addItem")}</Button>
          <Button size="sm" onClick={() => setEditingCost({ kind: cfg.defaultCostKind, spent_at: todayIso(), currency: item.currency })}><Plus /> {tk("addCost")}</Button>
        </div>
      )}>
      {list.isLoading ? <LoadingRows rows={6} /> : list.error ? <Panel><ErrorState error={list.error} onRetry={() => list.refetch()} /></Panel> : !item ? (
        <Panel>
          <EmptyState icon={Icon} title={tk("empty")} text={tk("emptyText")}
            action={<Button onClick={() => setEditingItem(blank)}><Plus /> {tk("addItem")}</Button>} />
        </Panel>
      ) : (
        <div className="space-y-4">
          {items.length > 1 && (
            <div className="flex flex-wrap gap-2" role="tablist" aria-label={tk("items")}>
              {items.map((c) => (
                <Button key={c.id} role="tab" aria-selected={c.id === item.id} size="sm" variant={c.id === item.id ? "secondary" : "ghost"}
                  className={cn(!c.is_active && "opacity-60")} onClick={() => setSelected(c.id)}>
                  <Icon /> {c.name}
                </Button>
              ))}
            </div>
          )}
          <ItemOverview cfg={cfg} tk={tk} item={item} onEditItem={() => setEditingItem(item)} onEditCost={setEditingCost} />
        </div>
      )}
      {editingItem && <cfg.ItemDialog item={editingItem} onClose={() => setEditingItem(null)} onSaved={(id) => setSelected(id)} />}
      {editingCost && item && <CostDialog cfg={cfg} tk={tk} cost={editingCost} items={items} itemId={item.id} onClose={() => setEditingCost(null)} />}
    </Page>
  );
}

type Tk = (key: string, params?: Record<string, string | number>) => string;

function ItemOverview({ cfg, tk, item, onEditItem, onEditCost }: { cfg: TrackerConfig; tk: Tk; item: TrackedItem; onEditItem: () => void; onEditCost: (c: Partial<Cost>) => void }) {
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const q = useFinance<Overview>(`${cfg.api}.overview`, { [cfg.idKey]: item.id, year });
  const [editingReminder, setEditingReminder] = useState<Partial<Reminder> | null>(null);
  const d = q.data;
  const budget = item.monthly_budget;
  const years = Array.from(new Set([thisYear, ...(d?.years ?? [])])).sort((a, b) => b - a);
  const thisMonth = d?.months.find((m) => m.period === currentPeriod());
  const overMonths = budget ? (d?.months ?? []).filter((m) => m.total > budget).length : 0;
  const hasIncome = !!d?.year_income;
  const Icon = cfg.icon;

  return (
    <>
      <Panel>
        <div className="flex flex-wrap items-center gap-3">
          <span className="icon-tile bg-secondary text-foreground"><Icon className="h-5 w-5" aria-hidden /></span>
          <div className="min-w-0 flex-1 basis-40">
            <p className="text-lg font-semibold">{item.name}{!item.is_active && <span className="ml-2 text-sm font-normal text-muted-foreground">{tk("inactive")}</span>}</p>
            <p className="text-sm text-muted-foreground">
              {cfg.describe(item) || tk("noDetails")}
              {item.is_default && `, ${tk("bankDefault")}`}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-3">
            <NativeSelect aria-label={tk("year")} className="h-9 w-24" value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </NativeSelect>
            <Button size="icon" variant="ghost" aria-label={tk("editItem", { name: item.name })} onClick={onEditItem}><Pencil className="h-4 w-4" /></Button>
          </div>
        </div>
      </Panel>

      {q.isLoading ? <LoadingRows rows={6} /> : q.error || !d ? <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel> : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {year === thisYear && (
              <Stat label={tk("thisMonth")} value={<Money value={thisMonth?.total ?? 0} />}
                hint={budget ? tk("ofBudget", { budget: formatMoney(budget, item.currency) }) : undefined} />
            )}
            <Stat label={tk("yearTotal", { year })} value={<Money value={d.year_total} />} />
            <Stat label={tk("perMonth")} value={d.avg_month !== null ? <Money value={d.avg_month} /> : "—"}
              hint={d.months_counted ? tk("perMonthHint", { count: d.months_counted }) : undefined} />
            {hasIncome ? (
              <Stat label={tk("netPerMonth")} value={d.avg_net != null ? <Money value={d.avg_net} tone="auto" sign /> : "—"}
                hint={tk("incomeYear", { amount: formatMoney(d.year_income, "EUR") })} />
            ) : (
              <Stat label={tk("budget")} value={budget ? <Money value={budget} currency={item.currency} /> : "—"}
                hint={budget ? tk("overMonths", { count: overMonths }) : tk("noBudget")} />
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <MonthsPanel tk={tk} overview={d} budget={budget} />
            <div className="space-y-4">
              <RemindersPanel cfg={cfg} tk={tk} reminders={d.reminders} currency={item.currency} onEdit={setEditingReminder} />
              <Panel title={tk("byKind")}>
                {d.by_kind.length ? (
                  <ul className="space-y-2 text-sm">
                    {d.by_kind.map((k) => {
                      const income = cfg.incomeKinds?.includes(k.kind);
                      return (
                        <li key={k.kind} className="flex items-center justify-between gap-3">
                          <span>{tk(`kind.${k.kind}`)} <span className="text-muted-foreground">({k.count})</span></span>
                          <Money value={k.total} className={cn(income && "text-success")} sign={income} />
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className="text-sm text-muted-foreground">{tk("noCostsYear")}</p>}
              </Panel>
            </div>
          </div>

          <CostsPanel cfg={cfg} tk={tk} costs={d.costs} lastOdometer={d.last_odometer ?? null} onEdit={onEditCost} />
        </>
      )}
      {editingReminder && <ReminderDialog cfg={cfg} tk={tk} reminder={editingReminder} itemId={item.id} onClose={() => setEditingReminder(null)} />}
    </>
  );
}

/** Each month as paid (a repair or a yearly tax stands out, and can go over the budget). */
function MonthsPanel({ tk, overview: d, budget }: { tk: Tk; overview: Overview; budget: number | null }) {
  const { hidden } = usePrivacy();
  const max = Math.max(1, budget ?? 0, ...d.months.map((m) => m.total));
  return (
    <Panel title={tk("byMonth")} description={tk("byMonthText")}>
      <ul className="space-y-2">
        {d.months.map((m) => {
          const over = budget !== null && m.total > budget;
          const top = Object.entries(m.by_kind).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => tk(`kind.${k}`)).join(", ");
          return (
            <li key={m.period} className="grid grid-cols-[4.75rem_minmax(0,1fr)_5.5rem] items-center gap-2 text-sm sm:grid-cols-[6.5rem_minmax(0,1fr)_6.5rem] sm:gap-3">
              <span className="capitalize text-muted-foreground">{formatMonthName(m.period)}</span>
              <div className="min-w-0">
                <div className="relative h-2.5 rounded-full bg-secondary" aria-hidden>
                  {!hidden && <div className={cn("h-2.5 rounded-full", over ? "bg-destructive" : "bg-muted-foreground")} style={{ width: `${(m.total / max) * 100}%` }} />}
                  {!hidden && budget !== null && <div className="absolute inset-y-[-3px] w-px bg-foreground/60" style={{ left: `${(budget / max) * 100}%` }} />}
                </div>
                {(top || !!m.income) && (
                  <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {top && <span>{top}</span>}
                    {over && <span className="text-destructive">{tk("overBudget")}</span>}
                    {!!m.income && <span className="text-success">{tk("incomeMonth", { amount: formatMoney(m.income, "EUR") })}</span>}
                  </p>
                )}
              </div>
              <Money value={m.total} className={cn("text-right", over && "text-destructive")} />
            </li>
          );
        })}
      </ul>
      {budget !== null && <p className="mt-3 text-xs text-muted-foreground">{tk("budgetLine")}</p>}
    </Panel>
  );
}

function RemindersPanel({ cfg, tk, reminders, currency, onEdit }: { cfg: TrackerConfig; tk: Tk; reminders: Reminder[]; currency: string; onEdit: (r: Partial<Reminder>) => void }) {
  const done = useFinanceMutation(`${cfg.api}.reminder_done`);
  const del = useFinanceMutation(`${cfg.api}.reminder_delete`);
  const { toast } = useToast();
  const now = todayIso();
  const active = reminders.filter((r) => r.is_active);
  const title = (r: Reminder) => r.title || tk(`kind.${r.kind}`);
  return (
    <Panel title={tk("reminders")} description={tk("remindersText")}
      action={<Button size="sm" variant="outline" onClick={() => onEdit({ kind: cfg.defaultReminder.kind, due_date: now, every_months: cfg.defaultReminder.every_months, remind_days_before: 7 })}><Plus /> {t("common.add")}</Button>}>
      {active.length ? (
        <ul className="divide-y divide-border">
          {active.map((r) => {
            const overdue = r.due_date < now;
            return (
              <li key={r.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                <BellRing className={cn("mt-0.5 h-5 w-5 shrink-0", overdue ? "text-destructive" : "text-muted-foreground")} aria-hidden />
                <div className="min-w-0 flex-1 text-sm">
                  <p className="font-medium">{title(r)}</p>
                  <p className={cn("text-xs", overdue ? "text-destructive" : "text-muted-foreground")}>
                    {overdue ? tk("overdueSince", { date: formatDate(r.due_date) }) : tk("dueOn", { date: formatDate(r.due_date) })}
                    {r.every_months ? `, ${tk("everyMonths", { count: r.every_months })}` : `, ${tk("once")}`}
                    {r.amount !== null && <>, ≈ <Money value={r.amount} currency={currency} /></>}
                  </p>
                </div>
                <div className="-mr-2 flex shrink-0">
                  <Button size="icon" variant="ghost" aria-label={tk("markDone", { name: title(r) })} disabled={done.isPending}
                    onClick={() => done.mutate({ id: r.id }, { onSuccess: () => toast({ title: tk("reminderDone") }) })}><CheckCircle2 className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" aria-label={tk("editReminder", { name: title(r) })} onClick={() => onEdit(r)}><Pencil className="h-4 w-4" /></Button>
                  <ConfirmAction trigger={<Button size="icon" variant="ghost" aria-label={tk("deleteReminder", { name: title(r) })}><Trash2 className="h-4 w-4" /></Button>}
                    title={tk("deleteReminder", { name: title(r) })} description={tk("deleteReminderText")} confirmLabel={t("common.delete")}
                    onConfirm={() => del.mutate({ id: r.id })} />
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p className="text-sm text-muted-foreground">{tk("noReminders")}</p>}
    </Panel>
  );
}

function CostsPanel({ cfg, tk, costs, lastOdometer, onEdit }: { cfg: TrackerConfig; tk: Tk; costs: Cost[]; lastOdometer: number | null; onEdit: (c: Partial<Cost>) => void }) {
  const del = useFinanceMutation(`${cfg.api}.cost_delete`);
  const { toast } = useToast();
  return (
    <Panel title={tk("costs")} description={cfg.odometer && lastOdometer !== null ? tk("lastOdometer", { km: formatNumber(lastOdometer, 0) }) : tk("costsText")}
      flush={costs.length > 0}>
      {costs.length ? (
        <>
        {/* Phones: one card per cost, amount always on screen. */}
        <ul className="divide-y divide-border/60 lg:hidden">
          {costs.map((c) => {
            const income = cfg.incomeKinds?.includes(c.kind);
            return (
              <li key={c.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{tk(`kind.${c.kind}`)}</p>
                    <p className="truncate text-xs text-muted-foreground" title={c.note ?? c.bank_text ?? ""}>
                      <span className="stat-number">{formatDate(c.spent_at)}</span>
                      {(c.note || c.bank_text) ? `, ${c.note || c.bank_text}` : ""}
                      {cfg.odometer && c.odometer != null ? `, ${formatNumber(c.odometer, 0)} ${tk("km")}` : ""}
                    </p>
                    <p className="flex items-center gap-1 text-xs text-muted-foreground">
                      {c.transaction_id ? <><Landmark className="h-3.5 w-3.5" aria-hidden /> {tk("fromBank")}</> : tk("byHand")}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Money value={c.amount} currency={c.currency} className={cn("text-sm", income && "text-success")} sign={income} />
                    <span className="flex">
                      <Button size="icon" variant="ghost" aria-label={tk("editCost")} onClick={() => onEdit(c)}><Pencil className="h-4 w-4" /></Button>
                      <ConfirmAction trigger={<Button size="icon" variant="ghost" aria-label={tk("deleteCost")}><Trash2 className="h-4 w-4" /></Button>}
                        title={tk("deleteCost")} description={c.transaction_id ? tk("deleteBankCostText") : tk("deleteCostText")} confirmLabel={t("common.delete")}
                        onConfirm={() => del.mutate({ id: c.id }, { onSuccess: () => toast({ title: tk("costDeleted") }) })} />
                    </span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        <div className="relative hidden overflow-x-auto modern-scrollbar lg:block">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th scope="col" className="px-4 py-2.5 font-medium">{t("accounts.date")}</th>
                <th scope="col" className="px-2 py-2.5 font-medium">{tk("kindCol")}</th>
                <th scope="col" className="px-2 py-2.5 font-medium">{tk("details")}</th>
                {cfg.odometer && <th scope="col" className="px-2 py-2.5 text-right font-medium">{tk("km")}</th>}
                <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("plan.amount")}</th>
                <th scope="col" className="w-20 px-2 py-2.5"><span className="sr-only">{t("portfolio.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {costs.map((c) => {
                const income = cfg.incomeKinds?.includes(c.kind);
                return (
                  <tr key={c.id} className="border-b border-border/60 last:border-0">
                    <td className="whitespace-nowrap px-4 py-2.5">{formatDate(c.spent_at)}</td>
                    <td className="px-2 py-2.5">{tk(`kind.${c.kind}`)}</td>
                    <td className="px-2 py-2.5">
                      <p className="max-w-[18rem] truncate" title={c.note ?? c.bank_text ?? ""}>{c.note || c.bank_text || "—"}</p>
                      <p className="flex items-center gap-1 text-xs text-muted-foreground">
                        {c.transaction_id ? <><Landmark className="h-3.5 w-3.5" aria-hidden /> {tk("fromBank")}</> : tk("byHand")}
                      </p>
                    </td>
                    {cfg.odometer && <td className="px-2 py-2.5 text-right stat-number">{c.odometer != null ? formatNumber(c.odometer, 0) : "—"}</td>}
                    <td className="px-2 py-2.5 text-right"><Money value={c.amount} currency={c.currency} className={cn(income && "text-success")} sign={income} /></td>
                    <td className="whitespace-nowrap px-2 py-2.5 text-right">
                      <Button size="icon" variant="ghost" aria-label={tk("editCost")} onClick={() => onEdit(c)}><Pencil className="h-4 w-4" /></Button>
                      <ConfirmAction trigger={<Button size="icon" variant="ghost" aria-label={tk("deleteCost")}><Trash2 className="h-4 w-4" /></Button>}
                        title={tk("deleteCost")} description={c.transaction_id ? tk("deleteBankCostText") : tk("deleteCostText")} confirmLabel={t("common.delete")}
                        onConfirm={() => del.mutate({ id: c.id }, { onSuccess: () => toast({ title: tk("costDeleted") }) })} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      ) : <p className="text-sm text-muted-foreground">{tk("noCostsYear")}</p>}
    </Panel>
  );
}

function CostDialog({ cfg, tk, cost, items, itemId, onClose }: { cfg: TrackerConfig; tk: Tk; cost: Partial<Cost>; items: TrackedItem[]; itemId: number; onClose: () => void }) {
  const fromBank = !!cost.transaction_id;
  const [f, setF] = useState({
    item: String(itemId), kind: cost.kind ?? cfg.defaultCostKind, spent_at: cost.spent_at ?? todayIso(),
    amount: cost.amount != null ? numText(Number(cost.amount)) : "", currency: cost.currency ?? "EUR",
    odometer: cost.odometer != null ? String(cost.odometer) : "", note: cost.note ?? "", remember: false,
  });
  const save = useFinanceMutation(`${cfg.api}.cost_upsert`);
  const { toast } = useToast();
  const amount = parseNum(f.amount);
  const dateErr = fromBank ? undefined : dateError(f.spent_at);
  const amountErr = fromBank ? undefined : amountError(f.amount);
  const kmErr = cfg.odometer ? intError(f.odometer, 0, MAX_ODOMETER, "invalid_odometer") : undefined;
  const valid = !kmErr && (fromBank || (f.amount.trim() !== "" && amount >= 0 && !!f.spent_at && !dateErr && !amountErr));
  // a bank payment stays a cost, bank income stays income
  const wasIncome = !!cfg.incomeKinds?.includes(cost.kind ?? "");
  const kinds = fromBank ? cfg.kinds.filter((k) => !!cfg.incomeKinds?.includes(k) === wasIncome) : cfg.kinds;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{cost.id ? tk("editCost") : tk("addCost")}</DialogTitle>
          <DialogDescription>{fromBank ? tk("bankCostText") : tk("costDialogText")}</DialogDescription>
        </DialogHeader>
        <form id="cost-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          save.mutate({
            id: cost.id, [cfg.idKey]: Number(f.item), kind: f.kind, spent_at: f.spent_at, amount, currency: f.currency,
            ...(cfg.odometer ? { odometer: f.odometer ? Number(f.odometer) : null } : {}), note: f.note.trim() || null,
            ...(fromBank && f.remember ? { remember: true } : {}),
          }, {
            onSuccess: () => { toast({ title: t("plan.changesSaved") }); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          {items.length > 1 && (
            <Field id="cost-item" label={tk("item")}>
              <NativeSelect id="cost-item" value={f.item} onChange={(e) => setF({ ...f, item: e.target.value })}>
                {items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </NativeSelect>
            </Field>
          )}
          {/* With several cars or properties, a bank payment's payee can be sent to the chosen one from now on. */}
          {items.length > 1 && fromBank && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-foreground" checked={f.remember}
                onChange={(e) => setF({ ...f, remember: e.target.checked })} />
              <span>{cost.bank_text ? t("costs.rememberPayee", { payee: cost.bank_text }) : t("costs.rememberPayeeGeneric")}</span>
            </label>
          )}
          <Field id="cost-kind" label={tk("kindCol")}>
            <NativeSelect id="cost-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
              {kinds.map((k) => <option key={k} value={k}>{tk(`kind.${k}`)}</option>)}
            </NativeSelect>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="cost-date" label={t("accounts.date")} required error={dateErr}><Input id="cost-date" type="date" min="1900-01-01" max="2100-12-31" disabled={fromBank} value={f.spent_at} {...invalidProps("cost-date", dateErr)} onChange={(e) => setF({ ...f, spent_at: e.target.value })} /></Field>
            <Field id="cost-amount" label={t("plan.amount")} required hint={f.currency} error={amountErr}><NumberInput id="cost-amount" disabled={fromBank} value={f.amount} {...invalidProps("cost-amount", amountErr)} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          </div>
          {cfg.odometer && (
            <Field id="cost-km" label={tk("odometer")} hint={tk("odometerHint")} error={kmErr}>
              <Input id="cost-km" inputMode="numeric" maxLength={9} value={f.odometer} {...invalidProps("cost-km", kmErr)} onChange={(e) => setF({ ...f, odometer: e.target.value.replace(/\D/g, "") })} />
            </Field>
          )}
          <Field id="cost-note" label={tk("note")}><Input id="cost-note" value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="cost-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{cost.id ? t("plan.saveChanges") : tk("addCost")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReminderDialog({ cfg, tk, reminder, itemId, onClose }: { cfg: TrackerConfig; tk: Tk; reminder: Partial<Reminder>; itemId: number; onClose: () => void }) {
  const [f, setF] = useState({
    kind: reminder.kind ?? cfg.defaultReminder.kind, title: reminder.title ?? "", due_date: reminder.due_date ?? todayIso(),
    every_months: reminder.every_months != null ? String(reminder.every_months) : "", remind_days_before: String(reminder.remind_days_before ?? 7),
    amount: reminder.amount != null ? numText(Number(reminder.amount)) : "",
  });
  const save = useFinanceMutation(`${cfg.api}.reminder_upsert`);
  const { toast } = useToast();
  const kindName = tk(`kind.${f.kind}`);
  const dateErr = dateError(f.due_date);
  const amountErr = amountError(f.amount);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{reminder.id ? tk("editReminder", { name: f.title || kindName }) : tk("addReminder")}</DialogTitle>
          <DialogDescription>{tk("reminderDialogText")}</DialogDescription>
        </DialogHeader>
        <form id="rem-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!f.due_date || dateErr || amountErr) return;
          save.mutate({
            id: reminder.id, [cfg.idKey]: itemId, kind: f.kind, title: f.title.trim() || null, due_date: f.due_date,
            every_months: f.every_months ? Number(f.every_months) : null, remind_days_before: Number(f.remind_days_before),
            amount: f.amount.trim() ? parseNum(f.amount) : null,
          }, {
            onSuccess: () => { toast({ title: t("plan.changesSaved") }); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <div className="grid grid-cols-2 gap-3">
            <Field id="rem-kind" label={tk("kindCol")}>
              <NativeSelect id="rem-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
                {cfg.kinds.filter((k) => !cfg.noReminderKinds?.includes(k)).map((k) => <option key={k} value={k}>{tk(`kind.${k}`)}</option>)}
              </NativeSelect>
            </Field>
            <Field id="rem-title" label={tk("reminderName")}><Input id="rem-title" value={f.title} maxLength={80} placeholder={kindName} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field id="rem-date" label={tk("nextDate")} required error={dateErr}><Input id="rem-date" type="date" min="1900-01-01" max="2100-12-31" value={f.due_date} {...invalidProps("rem-date", dateErr)} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></Field>
            <Field id="rem-every" label={tk("repeat")}>
              <NativeSelect id="rem-every" value={f.every_months} onChange={(e) => setF({ ...f, every_months: e.target.value })}>
                <option value="">{tk("once")}</option>
                {[1, 3, 6, 12, 24, 36, 48].map((m) => <option key={m} value={m}>{tk("everyMonths", { count: m })}</option>)}
              </NativeSelect>
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field id="rem-days" label={t("recurring.remindBefore")}>
              <NativeSelect id="rem-days" value={f.remind_days_before} onChange={(e) => setF({ ...f, remind_days_before: e.target.value })}>
                {[0, 1, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d === 0 ? t("recurring.onTheDay") : d}</option>)}
              </NativeSelect>
            </Field>
            <Field id="rem-amount" label={tk("expectedAmount")} error={amountErr}><NumberInput id="rem-amount" value={f.amount} {...invalidProps("rem-amount", amountErr)} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          </div>
          <p className="text-sm text-muted-foreground">{tk("reminderAuto")}</p>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="rem-form" disabled={!f.due_date || !!dateErr || !!amountErr || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{reminder.id ? t("plan.saveChanges") : t("common.add")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
