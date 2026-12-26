import { useState } from "react";
import { useNavigate } from "react-router";
import { Bell, BellRing, CheckCheck, ChevronRight, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Account, AlertKind, AlertRule, Category, NotificationItem } from "@/lib/finance-types";
import { formatEur, formatMoney, formatPrice, formatRelative, maskAmounts } from "@/lib/format";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";
import { assetTitle } from "@/lib/asset-name";
import { displayName } from "@/lib/seed-names";
import { amountError, invalidProps, parseNum, percentError } from "@/lib/validate";

const kindLabel = (k: AlertKind) => t(`alerts.kind.${k}` as MessageKey);

function describe(r: AlertRule): string {
  switch (r.kind) {
    case "price_above": case "price_below": return `${assetTitle(r.asset_symbol ?? "")}: ${kindLabel(r.kind).toLowerCase()} ${formatPrice(r.threshold, r.asset_currency ?? "EUR")}`;
    case "price_change_pct": return t("alerts.desc.change", { symbol: assetTitle(r.asset_symbol ?? ""), pct: r.threshold });
    case "budget_exceeded": return t("alerts.desc.budget", { category: r.category_name ? displayName(r.category_name) : t("alerts.desc.wholeBudget"), pct: r.threshold });
    case "large_expense": return t("alerts.desc.largeExpense", { amount: formatEur(r.threshold) });
    case "low_balance": return t("alerts.desc.lowBalance", { account: displayName(r.account_name), amount: formatMoney(r.threshold, r.account_currency ?? "EUR") });
  }
}

const Alerts = () => {
  const n = useFinance<{ unread: number; items: NotificationItem[] }>("notifications.list", { limit: 100 });
  const rules = useFinance<{ items: AlertRule[] }>("alerts.list");
  const markRead = useFinanceMutation("notifications.mark_read");
  const navigate = useNavigate();
  const [tab, setTab] = useState("feed");

  return (
    <Page title={t("alerts.title")} subtitle={t("alerts.subtitle")}>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="feed">{t("alerts.feed")}{n.data?.unread ? ` (${n.data.unread})` : ""}</TabsTrigger>
          <TabsTrigger value="rules">{t("alerts.rulesTab")}</TabsTrigger>
        </TabsList>

        <TabsContent value="feed" className="mt-4">
          <Panel bodyClassName="p-0"
            title={t("alerts.all")}
            action={n.data?.unread ? <Button size="sm" variant="outline" onClick={() => markRead.mutate({ all: true })}><CheckCheck /> {t("alerts.markAllRead")}</Button> : undefined}>
            {n.isLoading ? <div className="p-4"><LoadingRows /></div> : n.error ? <ErrorState error={n.error} onRetry={() => n.refetch()} /> : n.data?.items.length ? (
              <ul className="divide-y divide-border">
                {n.data.items.map((it) => (
                  <li key={it.id}>
                    <button type="button" className={cn("flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none sm:px-5", it.read_at && "opacity-70")}
                      onClick={() => { if (!it.read_at) markRead.mutate({ id: it.id }); if (it.link) navigate(it.link); }}>
                      <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", !it.read_at && "bg-foreground")}>{!it.read_at && <span className="sr-only">{t("dashboard.unread")}</span>}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">{maskAmounts(it.title)}</span>
                        <span className="block text-sm text-muted-foreground">{maskAmounts(it.body)}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{formatRelative(it.created_at)}</span>
                      {/* Only the rows that open a page have a chevron; the others keep its room, so the times line up. */}
                      {it.link ? <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> : <span className="w-4 shrink-0" aria-hidden />}
                    </button>
                  </li>
                ))}
              </ul>
            ) : <EmptyState icon={Bell} title={t("dashboard.noAlerts")} text={t("alerts.emptyText")}
              action={<Button onClick={() => setTab("rules")}><BellRing /> {t("alerts.setUpCta")}</Button>} />}
          </Panel>
        </TabsContent>

        <TabsContent value="rules" className="mt-4">
          <Panel title={t("alerts.rules")} description={t("alerts.rulesText")} action={!!rules.data?.items.length && <RuleDialog />}>
            {rules.isLoading ? <LoadingRows /> : rules.error ? <ErrorState error={rules.error} onRetry={() => rules.refetch()} /> : rules.data?.items.length ? (
              <ul className="divide-y divide-border">
                {rules.data.items.map((r) => <RuleRow key={r.id} rule={r} />)}
              </ul>
            ) : <EmptyState icon={BellRing} title={t("alerts.noRules")} text={t("alerts.noRulesText")} action={<RuleDialog />} />}
          </Panel>
        </TabsContent>
      </Tabs>
    </Page>
  );
};

function RuleRow({ rule: r }: { rule: AlertRule }) {
  const save = useFinanceMutation("alerts.upsert");
  const del = useFinanceMutation("alerts.delete");
  const { toast } = useToast();
  return (
    <li className="flex items-center gap-3 py-3 text-sm">
      <Switch checked={r.is_active} aria-label={t("alerts.activeLabel", { rule: describe(r) })}
        onCheckedChange={(v) => save.mutate({ ...r, is_active: v }, { onError: (e) => toast({ title: t("alerts.notChanged"), description: e.message, variant: "destructive" }) })} />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{describe(r)}</p>
        <p className="text-xs text-muted-foreground">
          {kindLabel(r.kind)}{r.last_triggered_at ? t("alerts.lastTriggered", { when: formatRelative(r.last_triggered_at) }) : ""}{r.note ? `, ${displayName(r.note)}` : ""}
        </p>
      </div>
      <ConfirmAction trigger={<Button variant="ghost" size="icon" aria-label={t("budget.deleteRule")}><Trash2 className="h-4 w-4" /></Button>}
        title={t("budget.deleteRuleTitle")} description={describe(r)} confirmLabel={t("budget.deleteRule")}
        onConfirm={() => del.mutate({ id: r.id }, { onSuccess: () => toast({ title: t("budget.ruleDeleted") }) })} />
    </li>
  );
}

function RuleDialog() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<AlertKind>("large_expense");
  const [threshold, setThreshold] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [accountId, setAccountId] = useState("");
  const cats = useFinance<{ items: Category[] }>("categories.list", {}, { enabled: open });
  const accounts = useFinance<{ items: Account[] }>("accounts.list", {}, { enabled: open });
  const save = useFinanceMutation("alerts.upsert");
  const { toast } = useToast();
  // budget: percent of the limit (up to 1000); large expense: an amount above 0; low balance: any amount
  const thErr = kind === "budget_exceeded" ? percentError(threshold, 1000)
    : amountError(threshold, kind === "low_balance" ? { negative: true } : { positive: true });
  const valid = threshold && !thErr && (kind !== "low_balance" || accountId);
  // A balance is compared in its account's own currency.
  const currency = accounts.data?.items.find((a) => String(a.id) === accountId)?.currency;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm"><Plus /> {t("alerts.newRule")}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("alerts.newRuleTitle")}</DialogTitle>
          <DialogDescription>{t("alerts.newRuleText")}</DialogDescription>
        </DialogHeader>
        <form id="rule-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          save.mutate({ kind, threshold: parseNum(threshold), category_id: kind === "budget_exceeded" ? categoryId || null : null,
            account_id: kind === "low_balance" ? accountId : null }, {
            onSuccess: () => { toast({ title: t("alerts.created") }); setOpen(false); setThreshold(""); },
            onError: (err) => toast({ title: t("alerts.notCreated"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="r-kind" label={t("budget.kind")}>
            <NativeSelect id="r-kind" value={kind} onChange={(e) => setKind(e.target.value as AlertKind)}>
              <option value="large_expense">{kindLabel("large_expense")}</option>
              <option value="budget_exceeded">{kindLabel("budget_exceeded")}</option>
              <option value="low_balance">{kindLabel("low_balance")}</option>
            </NativeSelect>
          </Field>
          {kind === "budget_exceeded" && (
            <Field id="r-cat" label={t("accounts.category")}>
              <NativeSelect id="r-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">{t("seed.wholeBudget")}</option>
                {(cats.data?.items ?? []).filter((c) => c.kind === "expense" && !c.is_archived).map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
              </NativeSelect>
            </Field>
          )}
          {kind === "low_balance" && (
            <Field id="r-acc" label={t("accounts.account")} required>
              <NativeSelect id="r-acc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">{t("alerts.chooseAccount")}</option>
                {(accounts.data?.items ?? []).map((a) => <option key={a.id} value={a.id}>{displayName(a.platform)}: {displayName(a.name)}</option>)}
              </NativeSelect>
            </Field>
          )}
          <Field id="r-th" required label={kind === "budget_exceeded" ? t("alerts.atPct") : kind === "large_expense" ? t("alerts.amountAbove") : `${t("alerts.balanceBelow")}${currency ? ` (${currency})` : ""}`}
            hint={kind === "budget_exceeded" ? t("alerts.pctHint") : undefined} error={thErr}>
            <NumberInput id="r-th" signed={kind === "low_balance"} value={threshold} {...invalidProps("r-th", thErr)} onChange={(e) => setThreshold(e.target.value)} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="rule-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("alerts.create")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Alerts;
