import type { ReactNode } from "react";
import { Link } from "react-router";
import { Repeat } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { BillList, DetectedSubscription } from "@/lib/finance-types";
import { formatDate, formatEur, formatMoney } from "@/lib/format";
import { EmptyState, LoadingRows, Money, Page, Panel, QueryState, Stat } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";

/** The next payment first (one that didn't come is in the past, so on top); without a date at the end. */
const byNextPayment = (a: DetectedSubscription, b: DetectedSubscription) => (a.next_expected ?? "9999").localeCompare(b.next_expected ?? "9999");

/**
 * Bills and subscriptions: repeating payments found in the bank transactions, each listed once. Those that go on are in
 * two groups by the next payment, with one that didn't come (missed) or has a new price (two payments in a row) marked;
 * those that stopped, and the ones the user hid, come after.
 */
const Subscriptions = () => {
  const q = useFinance<BillList>("subscriptions.list");
  return (
    <Page title={t("subscriptions.title")} subtitle={t("subscriptions.subtitle")}>
      <QueryState query={q} loading={<LoadingRows rows={5} />} isEmpty={(d) => !d.items.length} empty={(
        <Panel><EmptyState icon={Repeat} title={t("subscriptions.empty")}
          text={t("subscriptions.emptyText")}
          action={<Button asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>} /></Panel>
      )}>{(data) => <Body data={data} />}</QueryState>
    </Page>
  );
};

function Body({ data }: { data: BillList }) {
  const update = useFinanceMutation("subscriptions.update");
  const { toast } = useToast();
  const active = data.items.filter((s) => s.status === "active").sort(byNextPayment);
  const ended = data.items.filter((s) => s.status === "ended").sort((a, b) => b.last_seen.localeCompare(a.last_seen));
  const ignored = data.items.filter((s) => s.status === "ignored");
  const unrated = active.filter((s) => s.amount_eur === null).length;
  const groups = [
    { title: t("subscriptions.groupSubscriptions"), sum: data.monthly_eur, items: active.filter((s) => s.kind !== "bill") },
    { title: t("subscriptions.groupBills"), sum: data.bills_monthly_eur, items: active.filter((s) => s.kind === "bill") },
  ].filter((g) => g.items.length);

  const hide = (s: DetectedSubscription) => (
    <Button size="sm" variant="ghost" className="-mr-3 sm:mr-0" aria-label={t("subscriptions.hideNamed", { name: s.display_name })}
      onClick={() => update.mutate({ id: s.id, status: "ignored" }, { onSuccess: () => toast({ title: t("subscriptions.hidden", { name: s.display_name }) }) })}>
      {t("subscriptions.hide")}
    </Button>
  );
  const restore = (s: DetectedSubscription) => (
    <Button size="sm" variant="ghost" className="-mr-3 sm:mr-0" aria-label={t("subscriptions.restoreNamed", { name: s.display_name })}
      onClick={() => update.mutate({ id: s.id, status: "active" })}>
      {t("subscriptions.restore")}
    </Button>
  );

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Stat label={t("subscriptions.monthly")} value={<Money value={data.monthly_total_eur} />}
          hint={<>{t("subscriptions.yearly", { amount: formatEur(data.monthly_total_eur * 12) })}{unrated > 0 && `. ${t("plan.notCounted", { count: unrated })}`}</>} />
        <Stat label={t("bills.next30")} value={<Money value={data.upcoming_total_eur} />}
          hint={data.missed_count ? t("bills.missedCount", { count: data.missed_count }) : t("bills.next30Hint")} />
      </div>
      {groups.length === 0
        ? <Panel><p className="text-sm text-muted-foreground">{t("subscriptions.noneActive")}</p></Panel>
        : (
          <Panel className="overflow-hidden" bodyClassName="p-0">
            {groups.map((g, i) => (
              <section key={g.title}>
                <div className={cn("flex items-baseline justify-between gap-3 border-b border-border bg-muted/40 px-4 py-2.5 text-sm sm:px-5", i > 0 && "border-t")}>
                  <h2 className="font-semibold">{g.title}</h2>
                  <span className="stat-number text-muted-foreground">{t("subscriptions.perMonth", { amount: formatEur(g.sum) })}</span>
                </div>
                <List items={g.items} action={hide} />
              </section>
            ))}
            <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-5">
              {t("subscriptions.list")}. {t("subscriptions.wrongGroup", { bills: displayName("Сметки и комунални"), subscriptions: displayName("Абонаменти") })}
            </p>
          </Panel>
        )}
      {ended.length > 0 && (
        <Panel title={t("subscriptions.ended", { count: ended.length })} bodyClassName="p-0"><List items={ended} muted /></Panel>
      )}
      {ignored.length > 0 && (
        <Panel title={t("subscriptions.hiddenList", { count: ignored.length })} bodyClassName="p-0"><List items={ignored} muted action={restore} /></Panel>
      )}
    </div>
  );
}

function List({ items, action, muted }: { items: DetectedSubscription[]; action?: (s: DetectedSubscription) => ReactNode; muted?: boolean }) {
  return (
    <ul className="divide-y divide-border">
      {items.map((s) => {
        const missed = s.state === "missed" && s.status === "active";
        const changed = s.prev_amount !== null && s.price_changed_at !== null && s.status === "active";
        const paid = t("subscriptions.charges", { count: s.charges, date: formatDate(s.first_seen) });
        return (
          <li key={s.id} className={cn("flex items-start gap-3 px-4 py-3 text-sm sm:items-center sm:px-5", muted && "text-muted-foreground")}>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
                <span className="truncate">{s.display_name}</span>
                {missed && <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">{t("bills.missed")}</span>}
                {changed && (
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground">
                    {t("bills.priceWas", { amount: formatMoney(s.prev_amount ?? 0, s.currency) })}
                  </span>
                )}
              </p>
              {s.status === "active" && s.next_expected && <p className="text-xs">{t(missed ? "bills.missedText" : "bills.expected", { date: formatDate(s.next_expected) })}</p>}
              {s.status === "ended" && <p className="text-xs">{t("subscriptions.lastPaid", { date: formatDate(s.last_seen) })}</p>}
              <p className="text-xs text-muted-foreground">{s.account_name ? `${paid}, ${displayName(s.account_name)}` : paid}</p>
            </div>
            {/* On phones the button goes under the amount, so the name and dates keep most of the row. */}
            <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-3">
              <Money value={s.amount ?? s.avg_amount} currency={s.currency} />
              {action?.(s)}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export default Subscriptions;
