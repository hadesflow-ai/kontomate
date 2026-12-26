import { useState } from "react";
import { Loader2, Pencil, Plus, Target, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Goal } from "@/lib/finance-types";
import { formatDate, formatEur, maskAmounts } from "@/lib/format";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel, ProgressBar } from "@/components/finance/ui";
import { t, tNode, type MessageKey } from "@/i18n";
import { amountError, dateError, invalidProps, numText, parseNum } from "@/lib/validate";

const METRICS: Goal["metric"][] = ["net_worth", "investments", "cash", "manual"];
const metricLabel = (m: Goal["metric"]) => t(`goals.metric.${m}` as MessageKey);

const Goals = () => {
  const q = useFinance<{ monthly_growth_eur: number | null; items: Goal[] }>("goals.list");
  const [editing, setEditing] = useState<Partial<Goal> | null>(null);
  const del = useFinanceMutation("goals.delete");
  const { toast } = useToast();

  return (
    <Page title={t("goals.title")} subtitle={t("goals.subtitle")}
      right={<Button size="sm" onClick={() => setEditing({ metric: "net_worth" })}><Plus /> {t("goals.new")}</Button>}>
      {q.isLoading ? <LoadingRows rows={4} /> : q.error || !q.data ? <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel> : q.data.items.length ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {q.data.monthly_growth_eur !== null
              ? tNode("goals.growth", { amount: <Money value={q.data.monthly_growth_eur} tone="auto" sign /> })
              : t("goals.noForecast")}
          </p>
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
            {q.data.items.map((g) => (
              <li key={g.id} className="rounded-md border border-border bg-card p-4">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">{maskAmounts(g.name)}</p>
                    <p className="text-sm text-muted-foreground">{metricLabel(g.metric)}{g.target_date ? t("goals.byDate", { date: formatDate(g.target_date) }) : ""}</p>
                  </div>
                  <Button variant="ghost" size="icon" aria-label={t("plan.editItem", { name: g.name })} onClick={() => setEditing(g)}><Pencil className="h-4 w-4" /></Button>
                  <ConfirmAction trigger={<Button variant="ghost" size="icon" aria-label={t("plan.deleteItem", { name: g.name })}><Trash2 className="h-4 w-4" /></Button>}
                    title={t("plan.deleteTitle", { name: g.name })} description={t("goals.deleteText")} confirmLabel={t("goals.deleteGoal")}
                    onConfirm={() => del.mutate({ id: g.id }, { onSuccess: () => toast({ title: t("goals.deleted") }) })} />
                </div>
                <div className="mt-3 flex items-baseline justify-between gap-2">
                  <Money value={g.current} className="text-2xl" />
                  <span className="stat-number text-sm text-muted-foreground">{t("goals.of", { amount: formatEur(g.target_amount) })}</span>
                </div>
                <ProgressBar goal className="mt-2" value={g.current} max={g.target_amount} label={t("goals.progressTo", { name: g.name })} />
                <p className="mt-2 text-sm text-muted-foreground">
                  {g.current >= g.target_amount ? t("goals.reached") :
                    [g.eta && t("goals.eta", { date: formatDate(g.eta) }), g.needed_per_month && t("goals.needed", { amount: formatEur(g.needed_per_month) })].filter(Boolean).join(" ") || t("goals.pctDone", { pct: g.progress_pct ?? 0 })}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <Panel><EmptyState icon={Target} title={t("dashboard.noGoals")} text={t("goals.emptyText")}
          action={<Button onClick={() => setEditing({ metric: "net_worth" })}><Plus /> {t("goals.setFirst")}</Button>} /></Panel>
      )}
      {editing && <GoalDialog goal={editing} onClose={() => setEditing(null)} />}
    </Page>
  );
};

function GoalDialog({ goal, onClose }: { goal: Partial<Goal>; onClose: () => void }) {
  const [f, setF] = useState({
    name: goal.name ?? "", target_amount: goal.target_amount ? numText(goal.target_amount) : "", target_date: goal.target_date ?? "",
    metric: goal.metric ?? "net_worth", manual_current: goal.manual_current !== null && goal.manual_current !== undefined ? numText(goal.manual_current) : "",
  });
  const save = useFinanceMutation("goals.upsert");
  const { toast } = useToast();
  const targetErr = amountError(f.target_amount, { positive: true });
  const dateErr = dateError(f.target_date);
  const currentErr = f.metric === "manual" ? amountError(f.manual_current) : undefined;
  const valid = f.name.trim() && parseNum(f.target_amount) > 0 && !targetErr && !dateErr && !currentErr;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{goal.id ? t("goals.edit") : t("goals.new")}</DialogTitle>
          <DialogDescription>{t("goals.dialogText")}</DialogDescription>
        </DialogHeader>
        <form id="goal-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          save.mutate({ id: goal.id, name: f.name.trim(), target_amount: parseNum(f.target_amount), target_date: f.target_date || null,
            metric: f.metric, manual_current: f.metric === "manual" && f.manual_current.trim() ? parseNum(f.manual_current) : null }, {
            onSuccess: () => { toast({ title: goal.id ? t("goals.updated") : t("goals.added") }); onClose(); },
            onError: (err) => toast({ title: t("goals.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="g-name" label={t("plan.name")} required><Input id="g-name" value={f.name} maxLength={100} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("goals.namePh")} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="g-target" label={t("goals.target")} required error={targetErr}><NumberInput id="g-target" value={f.target_amount} {...invalidProps("g-target", targetErr)} onChange={(e) => setF({ ...f, target_amount: e.target.value })} /></Field>
            <Field id="g-date" label={t("goals.deadline")} error={dateErr}><Input id="g-date" type="date" min="1900-01-01" max="2100-12-31" value={f.target_date} {...invalidProps("g-date", dateErr)} onChange={(e) => setF({ ...f, target_date: e.target.value })} /></Field>
          </div>
          <Field id="g-metric" label={t("goals.counts")}>
            <NativeSelect id="g-metric" value={f.metric} onChange={(e) => setF({ ...f, metric: e.target.value as Goal["metric"] })}>
              {METRICS.map((k) => <option key={k} value={k}>{metricLabel(k)}</option>)}
            </NativeSelect>
          </Field>
          {f.metric === "manual" && (
            <Field id="g-current" label={t("goals.current")} error={currentErr}><NumberInput id="g-current" value={f.manual_current} {...invalidProps("g-current", currentErr)} onChange={(e) => setF({ ...f, manual_current: e.target.value })} /></Field>
          )}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="goal-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{goal.id ? t("plan.saveChanges") : t("goals.add")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Goals;
