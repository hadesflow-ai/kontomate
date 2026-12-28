import { useState } from "react";
import { CalendarClock, CheckCircle2, Circle, FileText, Loader2, Pencil, Plus, Trash2, Undo2 } from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { PlanSummary, RecurringInvestment } from "@/lib/finance-types";
import { formatDate, formatMoney, formatPeriod, formatQuantity } from "@/lib/format";
import { sumsByCurrency } from "@/lib/currencies";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import { assetDetail, assetTitle } from "@/lib/asset-name";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { amountError, intError, inUnit, invalidProps, numText, parseNum, quantityError } from "@/lib/validate";

interface AssetOption { id: number; symbol: string; name: string; unit: string; asset_class: string }

/** "1 g" / "2 pcs" for a quantity-based investment. */
const qtyLabel = (q: number | null, unit: string | null) =>
  q === null ? "" : `${formatQuantity(q, 4)} ${unit === "g" ? t("portfolio.grams") : t("recurring.pcs")}`;

/** Monthly investments with a reminder and a "done" checkmark per month. */
const Recurring = () => {
  const q = useFinance<{ period: string; items: RecurringInvestment[] }>("recurring.list");
  const [editing, setEditing] = useState<Partial<RecurringInvestment> | null>(null);
  const items = q.data?.items ?? [];
  const active = items.filter((i) => i.is_active);
  const done = active.filter((i) => i.done_this_month);
  const unpriced = active.filter((i) => i.estimated_amount === null).length;
  // The server converts other currencies: with any of them the total is the one of the monthly plan.
  const converted = active.some((i) => i.currency !== "EUR");
  const plan = useFinance<PlanSummary>("plan.summary", {}, { enabled: converted });
  const monthTotal = converted ? plan.data?.totals.investments_monthly_eur ?? null : active.reduce((s, i) => s + Number(i.estimated_amount ?? 0), 0);
  const blank = { currency: "EUR", day_of_month: 1, remind_days_before: 1, is_active: true };

  return (
    <Page title={t("recurring.title")} subtitle={t("recurring.subtitle")}
      right={items.length > 0 && <Button size="sm" onClick={() => setEditing(blank)}><Plus /> {t("recurring.new")}</Button>}>
      {q.isLoading ? <LoadingRows rows={5} /> : q.error ? <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel> : items.length ? (
        <div className="space-y-4">
          <Panel>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <p className="text-sm capitalize text-muted-foreground">{formatPeriod(q.data!.period)}</p>
                <p className="mt-1 text-2xl font-semibold stat-number">{t("recurring.doneOf", { done: done.length, total: active.length })}</p>
              </div>
              <div className="sm:text-right">
                <p className="text-sm text-muted-foreground">{t("recurring.planned")}</p>
                <Money value={monthTotal} className="text-xl" />
                {converted && <p className="text-xs text-muted-foreground stat-number">{sumsByCurrency(active.map((i) => ({ amount: i.estimated_amount, currency: i.currency })))}</p>}
                {unpriced > 0 && <p className="text-xs text-muted-foreground">{t("recurring.notCounted", { count: unpriced })}</p>}
              </div>
            </div>
          </Panel>
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
            {items.map((i) => <RecurringCard key={i.id} item={i} onEdit={() => setEditing(i)} />)}
          </ul>
        </div>
      ) : (
        <Panel>
          <EmptyState icon={CalendarClock} title={t("recurring.empty")}
            text={t("recurring.emptyText")}
            action={<Button onClick={() => setEditing(blank)}><Plus /> {t("recurring.addFirst")}</Button>} />
        </Panel>
      )}
      {editing && <RecurringDialog item={editing} onClose={() => setEditing(null)} />}
    </Page>
  );
};

function RecurringCard({ item: i, onEdit }: { item: RecurringInvestment; onEdit: () => void }) {
  const mark = useFinanceMutation("recurring.mark_done");
  const undo = useFinanceMutation("recurring.undo");
  const del = useFinanceMutation("recurring.delete");
  const { toast } = useToast();
  const [paying, setPaying] = useState(false);
  const due = new Date(i.due_date + "T00:00:00");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const overdue = i.is_active && !i.done_this_month && due < today;
  const byQuantity = i.quantity !== null;

  const markDone = (amount?: number) => mark.mutate({ id: i.id, amount }, {
    onSuccess: () => { setPaying(false); toast({ title: t("recurring.marked", { name: i.name }) }); },
    onError: (e) => toast({ title: t("recurring.notMarked"), description: e.message, variant: "destructive" }),
  });

  return (
    <li className={cn("rounded-md border bg-card p-4", overdue ? "border-destructive/50" : "border-border", !i.is_active && "opacity-60")}>
      <div className="flex items-start gap-3">
        {i.done_this_month ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden /> : <Circle className={cn("mt-0.5 h-5 w-5 shrink-0", overdue ? "text-destructive" : "text-muted-foreground")} aria-hidden />}
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{i.name}</p>
          <p className="text-sm text-muted-foreground">
            {t("recurring.everyMonth", { platform: i.platform, day: i.day_of_month })}{i.asset_symbol ? `, ${assetTitle(i.asset_symbol)}` : ""}
          </p>
          <p className={cn("mt-1 text-sm", overdue ? "text-destructive" : "text-muted-foreground")}>
            {!i.is_active ? t("recurring.paused")
              : i.done_this_month ? <>
                  {t("recurring.doneOn", { date: formatDate(i.done_at) })}
                  {i.done_amount !== null && <>, <Money value={i.done_amount} currency={i.currency} /></>}
                  {i.done_from_document && <span className="ml-1 inline-flex items-center gap-1"><FileText className="h-3.5 w-3.5" aria-hidden />{t("recurring.fromDocument")}</span>}
                </>
              : overdue ? t("recurring.overdue", { date: formatDate(i.due_date) }) : t("recurring.dueOn", { date: formatDate(i.due_date) })}
          </p>
          {i.total_invested > 0 && (
            <p className="text-xs text-muted-foreground">
              {byQuantity && i.total_quantity
                ? t("recurring.totalQty", { quantity: qtyLabel(i.total_quantity, i.asset_unit), amount: formatMoney(i.total_invested, i.currency) })
                : t("recurring.totalSoFar", { amount: formatMoney(i.total_invested, i.currency) })}
            </p>
          )}
        </div>
        {byQuantity ? (
          <div className="max-w-[40%] text-right">
            <p className="text-lg font-semibold stat-number">{qtyLabel(i.quantity, i.asset_unit)}</p>
            <p className="text-xs text-muted-foreground">
              {i.estimated_amount !== null ? t("recurring.approx", { amount: formatMoney(i.estimated_amount, i.currency) }) : t("recurring.noPrice")}
            </p>
          </div>
        ) : <Money value={i.amount} currency={i.currency} className="text-lg" />}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {i.is_active && (i.done_this_month ? (
          <Button size="sm" variant="outline" disabled={undo.isPending} onClick={() => undo.mutate({ id: i.id }, { onSuccess: () => toast({ title: t("recurring.unmarked") }) })}>
            <Undo2 /> {t("recurring.notDone")}
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={mark.isPending} onClick={() => (byQuantity ? setPaying(true) : markDone())}>
            {mark.isPending ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} {t("recurring.markDone")}
          </Button>
        ))}
        <div className="ml-auto flex items-center">
          <Button size="icon" variant="ghost" aria-label={t("plan.editItem", { name: i.name })} onClick={onEdit}><Pencil className="h-4 w-4" /></Button>
          <ConfirmAction trigger={<Button size="icon" variant="ghost" aria-label={t("plan.deleteItem", { name: i.name })}><Trash2 className="h-4 w-4" /></Button>}
            title={t("plan.deleteTitle", { name: i.name })} description={t("recurring.deleteText")} confirmLabel={t("common.delete")}
            onConfirm={() => del.mutate({ id: i.id }, { onSuccess: () => toast({ title: t("recurring.deleted") }) })} />
        </div>
      </div>
      {i.history.length > 0 && (
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">{t("recurring.history")}</summary>
          <ul className="mt-2 space-y-1">
            {i.history.map((h) => (
              <li key={h.period} className="flex justify-between gap-3">
                <span className="capitalize">{formatPeriod(h.period)}</span>
                <span className="flex items-center gap-2">
                  {h.quantity !== null && <span className="text-muted-foreground stat-number">{qtyLabel(h.quantity, i.asset_unit)}</span>}
                  <Money value={h.amount} currency={i.currency} />
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {paying && <PaidDialog item={i} busy={mark.isPending} onCancel={() => setPaying(false)} onConfirm={markDone} />}
    </li>
  );
}

/** Quantity-based month: what was actually paid (prefilled with the estimate at today's price). */
function PaidDialog({ item: i, busy, onCancel, onConfirm }: { item: RecurringInvestment; busy: boolean; onCancel: () => void; onConfirm: (amount: number) => void }) {
  const [amount, setAmount] = useState(i.estimated_amount !== null ? numText(i.estimated_amount) : "");
  const value = parseNum(amount);
  const amountErr = amountError(amount);
  const valid = amount.trim() !== "" && value >= 0 && !amountErr;
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("recurring.paidTitle")}</DialogTitle>
          <DialogDescription>{t("recurring.paidText", { quantity: qtyLabel(i.quantity, i.asset_unit), asset: i.asset_symbol ? assetTitle(i.asset_symbol) : i.name })}</DialogDescription>
        </DialogHeader>
        <form id="paid-form" className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (valid) onConfirm(value); }}>
          <Field id="paid-amount" label={t("recurring.paidLabel")} hint={i.currency} error={amountErr}>
            <NumberInput id="paid-amount" autoFocus value={amount} {...invalidProps("paid-amount", amountErr)} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <p className="text-sm text-muted-foreground">
            {t("recurring.paidTip")} <Link to="/import?kind=purchases" className="font-medium text-primary underline-offset-4 hover:underline">{t("recurring.paidTipLink")}</Link>
          </p>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button type="submit" form="paid-form" disabled={!valid || busy}>{busy ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} {t("recurring.markDone")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RecurringDialog({ item, onClose }: { item: Partial<RecurringInvestment>; onClose: () => void }) {
  const [f, setF] = useState({
    mode: (item.quantity != null ? "quantity" : "amount") as "amount" | "quantity",
    name: item.name ?? "", platform: item.platform ?? "", amount: item.amount ? numText(item.amount) : "", currency: item.currency ?? "EUR",
    quantity: item.quantity ? numText(item.quantity, "quantity") : "1", asset_id: item.asset_id ? String(item.asset_id) : "",
    day_of_month: String(item.day_of_month ?? 1), remind_days_before: item.remind_countdown ? "countdown" : String(item.remind_days_before ?? 1), is_active: item.is_active ?? true, note: item.note ?? "",
  });
  const assets = useFinance<{ items: AssetOption[] }>("assets.search", { q: "" }, { enabled: f.mode === "quantity" });
  const save = useFinanceMutation("recurring.upsert");
  const { toast } = useToast();
  const day = Number(f.day_of_month);
  const amount = parseNum(f.amount), quantity = parseNum(f.quantity, "quantity");
  const unit = assets.data?.items.find((a) => String(a.id) === f.asset_id)?.unit ?? null;
  const amountErr = f.mode !== "amount" ? undefined
    : amountError(f.amount, { positive: true }) ?? (item.amount && !f.amount.trim() && f.currency !== item.currency ? t("plan.newCurrencyAmount") : undefined);
  const qtyErr = f.mode === "quantity" ? quantityError(f.quantity) ?? (item.quantity && !f.quantity.trim() ? t("common.fillIn") : undefined) : undefined;
  const dayErr = intError(f.day_of_month, 1, 28, "day_range");
  const valid = f.name.trim() && f.platform.trim() && day >= 1 && day <= 28 && !amountErr && !qtyErr && !dayErr
    && (f.mode === "amount" ? amount > 0 : quantity > 0 && f.asset_id !== "");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{item.id ? t("recurring.edit") : t("recurring.newTitle")}</DialogTitle>
          <DialogDescription>{t("recurring.dialogText")}</DialogDescription>
        </DialogHeader>
        <form id="rec-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          const byQty = f.mode === "quantity";
          save.mutate({
            id: item.id, name: f.name.trim(), platform: f.platform.trim(), currency: f.currency,
            asset_id: byQty ? Number(f.asset_id) : item.asset_id ?? null,
            amount: byQty ? null : amount, quantity: byQty ? quantity : null,
            day_of_month: day, remind_countdown: f.remind_days_before === "countdown",
            remind_days_before: f.remind_days_before === "countdown" ? 0 : Number(f.remind_days_before), is_active: f.is_active, note: f.note.trim() || null,
          }, {
            onSuccess: () => { toast({ title: item.id ? t("plan.changesSaved") : t("recurring.added") }); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="ri-name" label={t("plan.name")} required><Input id="ri-name" value={f.name} maxLength={100} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("recurring.namePh")} /></Field>
          <Field id="ri-platform" label={t("recurring.platform")} required><Input id="ri-platform" value={f.platform} maxLength={60} onChange={(e) => setF({ ...f, platform: e.target.value })} placeholder="Trading 212" /></Field>
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{t("recurring.howMuch")}</legend>
            <div className="grid grid-cols-2 gap-2" role="radiogroup">
              {(["amount", "quantity"] as const).map((m) => (
                <label key={m} className={cn("flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm",
                  f.mode === m ? "border-foreground/60 bg-secondary font-medium" : "border-border")}>
                  <input type="radio" name="ri-mode" className="accent-foreground" checked={f.mode === m} onChange={() => setF({ ...f, mode: m })} />
                  {m === "amount" ? t("recurring.byAmount") : t("recurring.byQuantity")}
                </label>
              ))}
            </div>
          </fieldset>
          {f.mode === "amount" ? (
            <div className="grid grid-cols-3 gap-3">
              <Field id="ri-amount" label={t("plan.amount")} required className="col-span-2" error={amountErr}><NumberInput id="ri-amount" value={f.amount} {...invalidProps("ri-amount", amountErr)} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
              <Field id="ri-cur" label={t("plan.currency")}>
                <CurrencySelect id="ri-cur" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value, amount: inUnit(e.target.value, { n: item.amount, unit: item.currency }, f.amount) })} />
              </Field>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-3">
                <Field id="ri-asset" label={t("recurring.asset")} required className="col-span-2">
                  <NativeSelect id="ri-asset" value={f.asset_id}
                    onChange={(e) => setF({ ...f, asset_id: e.target.value, quantity: inUnit(e.target.value, { n: item.quantity, unit: String(item.asset_id) }, f.quantity, "quantity") })}>
                    <option value="">{assets.isLoading ? t("common.loading") : t("recurring.chooseAsset")}</option>
                    {(assets.data?.items ?? []).map((a) => <option key={a.id} value={a.id}>{[assetTitle(a.symbol), assetDetail(a.symbol, a.name)].filter(Boolean).join(", ")}</option>)}
                  </NativeSelect>
                </Field>
                <Field id="ri-qty" label={unit === "g" ? `${t("recurring.quantity")} (${t("portfolio.grams")})` : t("recurring.quantity")} required error={qtyErr}>
                  <NumberInput id="ri-qty" kind="quantity" isPublic={!item.quantity} value={f.quantity} {...invalidProps("ri-qty", qtyErr)} onChange={(e) => setF({ ...f, quantity: e.target.value })} />
                </Field>
              </div>
              <p className="text-sm text-muted-foreground">{t("recurring.quantityHint")}</p>
            </>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field id="ri-day" label={t("plan.dayOfMonth")} hint="1–28" error={dayErr}><Input id="ri-day" type="number" min={1} max={28} value={f.day_of_month} {...invalidProps("ri-day", dayErr)} onChange={(e) => setF({ ...f, day_of_month: e.target.value })} /></Field>
            <Field id="ri-remind" label={t("recurring.remindBefore")}>
              <NativeSelect id="ri-remind" value={f.remind_days_before} onChange={(e) => setF({ ...f, remind_days_before: e.target.value })}>
                {[0, 1, 2, 3, 5, 7].map((d) => <option key={d} value={d}>{d === 0 ? t("recurring.onTheDay") : d}</option>)}
                <option value="countdown">{t("recurring.countdown")}</option>
              </NativeSelect>
            </Field>
          </div>
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_active} onCheckedChange={(v) => setF({ ...f, is_active: v })} aria-label={t("recurring.active")} /> {t("recurring.active")}</label>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="rec-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{item.id ? t("plan.saveChanges") : t("recurring.add")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Recurring;
