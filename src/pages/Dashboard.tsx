import { useState } from "react";
import { Link } from "react-router";
import { Bell, CalendarClock, CheckCircle2, MessageSquare, PieChart, Plus, Target, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useFinance, useFinanceMutation } from "@/lib/api";
import { useAiStatus } from "@/lib/ai-status";
import type { Overview, Unvalued } from "@/lib/finance-types";
import { formatDate, formatEur, formatPeriod, formatQuantity, formatRelative, formatToday, maskAmounts } from "@/lib/format";
import { Change, EmptyState, ErrorState, LoadingRows, Money, NativeSelect, Panel, ProgressBar } from "@/components/finance/ui";
import { AttentionStrip } from "@/components/AttentionStrip";
import { CashflowSankey, type CashflowData } from "@/components/finance/CashflowSankey";
import { Breakdown } from "@/components/finance/charts";
import { NetWorthHistory } from "@/components/finance/NetWorthHistory";
import { Skeleton } from "@/components/ui/skeleton";
import { HideValuesToggle } from "@/components/HideValuesToggle";
import { t, tNode } from "@/i18n";
import { cn } from "@/lib/utils";
import { navPageAt } from "@/lib/nav";
import { useNavFilter } from "@/lib/nav-visibility";
import { useOnboarding, type OnboardingStatus } from "@/lib/onboarding";
import { displayName } from "@/lib/seed-names";
import { DemoBanner, GettingStarted, StartHereExtras, WelcomeGuide } from "@/components/onboarding/Onboarding";

/**
 * Dashboard: one question answered first — "what am I worth now, and what changed" —
 * then what needs attention, where the money went, and the month.
 */
const Dashboard = () => {
  // The server brings new prices every 15 minutes: a dashboard left open follows them.
  const q = useFinance<Overview>("dashboard.overview", {}, { refetchInterval: 5 * 60_000 });
  const ob = useOnboarding();
  const ai = useAiStatus();
  const aiMissing = !!ai.data && !ai.data.configured;
  const status = ob.data;

  // The guide while the account is empty, and nothing else: a page of zeros helps nobody. Finished or skipped, "Start
  // here" comes first. Neither while the demo is loaded. A guide opened again by hand (`reopened`, from Start here or
  // the checklist) shows whatever the account holds, and the checklist waits until it is closed.
  // A balance typed into the Cash account that is there from the start already counts as something to show.
  const hasMoney = !!q.data && (q.data.net_worth.total_eur !== 0 || q.data.net_worth.unvalued.length > 0);
  const empty = !!status && status.empty && !status.demo.loaded && !hasMoney;
  const guide = !!status && !status.state.done && (!!status.state.reopened || empty);
  const checklist = !!status && !guide && !status.empty && !status.demo.loaded && !status.state.checklist_hidden;
  const loading = q.isLoading || ob.isLoading;

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pb-16 pt-16 sm:px-6 md:pt-8 lg:px-8">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold leading-tight tracking-[-0.025em] sm:text-3xl">{t("nav.dashboard")}</h1>
          <p className="mt-1 text-sm text-muted-foreground first-letter:uppercase">{formatToday()}</p>
        </div>
        {/* The guide and "Start here" bring their own first step. */}
        {!guide && !empty && (
          <div className={cn("flex flex-wrap items-center gap-2", loading && "invisible")}>
            <Button asChild size="sm" variant="outline">
              <Link to={aiMissing ? "/settings#ai" : "/assistant"}><MessageSquare /> {t(aiMissing ? "dashboard.setUpAssistant" : "dashboard.askAssistant")}</Link>
            </Button>
            <Button asChild size="sm"><Link to="/import"><Plus /> {t("nav.addData")}</Link></Button>
          </div>
        )}
      </header>

      {loading ? <DashboardSkeleton /> : (
        <div className="space-y-4">
          {status?.demo.loaded && <DemoBanner />}
          {guide && <WelcomeGuide key="guide" status={status} />}
          {empty && !guide && <StartHere status={status} />}
          {checklist && <GettingStarted status={status} />}
          {!(guide && empty) && (q.data
            ? <DashboardBody data={q.data} />
            : <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel>)}
        </div>
      )}
    </div>
  );
};

function DashboardSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label={t("common.loading")}>
      <Skeleton className="h-64 w-full" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3"><Skeleton className="h-40" /><Skeleton className="h-40" /><Skeleton className="h-40" /></div>
    </div>
  );
}

/** An empty account after the guide: a bank statement is the first step. */
function StartHere({ status }: { status: OnboardingStatus }) {
  return (
    <Panel>
      <EmptyState icon={Wallet} title={t("dashboard.startHere")}
        text={t("dashboard.startHereTextImport")}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>
            <Button asChild variant="outline"><Link to="/import?kind=holdings">{t("import.positionsCta")}</Link></Button>
            <div className="basis-full"><StartHereExtras status={status} /></div>
          </div>
        } />
    </Panel>
  );
}

function DashboardBody({ data }: { data: Overview }) {
  const markRead = useFinanceMutation("notifications.mark_read");
  const visible = useNavFilter();
  const nw = data.net_worth;
  const m = data.month;
  const due = data.upcoming_investments.filter((i) => !i.done);
  // Someone who doesn't track investments isn't asked to plan them.
  const investing = data.upcoming_investments.length > 0 || visible(navPageAt("/recurring")!);

  return (
    <>
      {/* The one bold element: net worth */}
      <section className="card-hero rounded-xl border border-border bg-card" aria-labelledby="nw-title">
        <div className="grid gap-6 p-4 sm:p-6 lg:grid-cols-[minmax(0,8fr)_minmax(0,5fr)] xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col">
            <div className="flex items-center gap-1">
              <h2 id="nw-title" className="label-mono">{t("dashboard.netWorth")}</h2>
              <HideValuesToggle className="-my-1" />
            </div>
            <p className="stat-number mt-2 text-4xl leading-none tracking-[-0.025em] sm:text-5xl">{formatEur(nw.total_eur)}</p>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              {data.change_30d_eur !== null ? (
                <span className="flex items-center gap-1.5"><Change eur={data.change_30d_eur} pct={data.change_30d_pct} /> <span className="text-muted-foreground">{t("dashboard.in30days")}</span></span>
              ) : (
                <span className="text-muted-foreground">{t("dashboard.changeLater")}</span>
              )}
              {data.last_sync && <span className="text-muted-foreground">{t("dashboard.updated", { when: formatRelative(data.last_sync) })}</span>}
            </div>
            <NotInTotal items={nw.unvalued} />
            {/* The last point is today's live figure (dashboard.overview adds it). */}
            {data.history.length > 1 ? <NetWorthHistory history={data.history} /> : (
              <p className="mt-4 rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                {t("dashboard.chartStarts")}
              </p>
            )}
          </div>
          <div className="space-y-4 lg:border-l lg:border-border lg:pl-6">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-1 2xl:grid-cols-2">
              <BalanceTile icon={Wallet} label={t("dashboard.cash")} value={nw.cash_eur} className="bg-secondary text-foreground" to="/accounts" />
              <BalanceTile icon={PieChart} label={t("dashboard.investments")} value={nw.investments_eur} className="bg-secondary text-foreground" to="/portfolio" />
            </div>
            <Breakdown data={nw.by_class} stack />
          </div>
        </div>
      </section>

      <AttentionStrip />

      <CashflowPanel />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title={<span className="capitalize">{formatPeriod(m.period)}</span>} action={<Link to="/budget" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{t("dashboard.budget")}</Link>}>
          <dl className="space-y-2 text-sm">
            <Row label={t("common.income")}><Money value={m.income_eur} /></Row>
            <Row label={t("common.expenses")}><Money value={m.expenses_eur} /></Row>
            <Row label={t("dashboard.left")}><Money value={m.income_eur - m.expenses_eur} tone="auto" /></Row>
          </dl>
          {data.unvalued.filter((u) => u.kind === "transactions").map((u) => (
            <p key={u.currency} className="mt-2 text-xs text-muted-foreground">{t("dashboard.paymentsNotCounted", { count: u.count, currency: u.currency ?? "" })}</p>
          ))}
          {m.budget_eur > 0 ? (
            <div className="mt-4 space-y-1.5">
              <div className="flex justify-between text-xs text-muted-foreground">
                {/* Only what was spent in the categories that have a limit */}
                <span>{t("dashboard.budget")}</span><span className="stat-number">{formatEur(m.limited_spent_eur)} / {formatEur(m.budget_eur)}</span>
              </div>
              <ProgressBar value={m.limited_spent_eur} max={m.budget_eur} label={t("dashboard.budgetUsed")} />
            </div>
          ) : (
            <p className="mt-4 text-sm"><Link to="/budget" className="tap-target text-primary underline-offset-4 hover:underline">{t("dashboard.setBudget")}</Link></p>
          )}
        </Panel>

        {investing && <Panel title={t("dashboard.investmentsThisMonth")} action={<Link to="/recurring" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{t("common.all")}</Link>}>
          {data.upcoming_investments.length ? (
            <ul className="space-y-2.5">
              {data.upcoming_investments.map((i) => (
                <li key={i.id} className="flex items-center gap-3 text-sm">
                  {i.done ? <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-label={t("dashboard.done")} /> : <CalendarClock className="h-4 w-4 shrink-0 text-primary" aria-label={t("dashboard.upcoming")} />}
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate font-medium", i.done && "text-muted-foreground line-through")}>{i.name}</span>
                    <span className="text-xs text-muted-foreground">{i.platform}, {formatDate(i.due_date)}</span>
                  </span>
                  {i.amount === null && i.quantity !== null
                    ? <span className="stat-number whitespace-nowrap">{formatQuantity(i.quantity)}</span>
                    : <Money value={i.amount} currency={i.currency} />}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={CalendarClock} title={t("dashboard.noRecurring")} text={t("dashboard.noRecurringText")}
              action={<Button asChild variant="outline"><Link to="/recurring">{t("recurring.addFirst")}</Link></Button>} />
          )}
          {due.length > 0 && <p className="mt-3 text-xs text-muted-foreground">{t("dashboard.dueLeft", { count: due.length })}</p>}
        </Panel>}

        <Panel title={t("dashboard.latestAlerts")} action={<Link to="/alerts" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{data.notifications_unread ? t("dashboard.newCount", { count: data.notifications_unread }) : t("common.all")}</Link>}>
          {data.latest_notifications.length ? (
            <ul className="-mx-2 -my-1">
              {data.latest_notifications.map((n) => (
                <li key={n.id}>
                  <Link to={n.link ?? "/alerts"} onClick={() => { if (!n.read_at) markRead.mutate({ id: n.id }); }}
                    className="flex min-h-11 items-start gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", !n.read_at && "bg-foreground")}>{!n.read_at && <span className="sr-only">{t("dashboard.unread")}</span>}</span>
                    <span className="min-w-0">
                      <span className="block font-medium leading-snug">{maskAmounts(n.title)}</span>
                      <span className="block text-xs text-muted-foreground">{formatRelative(n.created_at)}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={Bell} title={t("dashboard.noAlerts")} text={t("dashboard.noAlertsText")}
              action={<Button asChild variant="outline"><Link to="/alerts">{t("alerts.setUpCta")}</Link></Button>} />
          )}
        </Panel>

        <Panel title={t("dashboard.goals")} action={<Link to="/goals" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{t("dashboard.manage")}</Link>}>
          {data.goals?.length ? (
            <ul className="space-y-4">
              {data.goals.slice(0, 4).map((g) => (
                <li key={g.id}>
                  <div className="flex items-baseline justify-between gap-2 text-sm">
                    <span className="truncate font-medium">{maskAmounts(g.name)}</span>
                    <span className="stat-number text-muted-foreground">{formatEur(g.current)} / {formatEur(g.target_amount)}</span>
                  </div>
                  <ProgressBar goal className="mt-1.5" value={g.current} max={g.target_amount} label={t("dashboard.goalProgress", { name: g.name })} />
                  <p className="mt-1 text-xs text-muted-foreground">
                    {g.current >= g.target_amount ? t("dashboard.goalReached") : g.eta ? t("dashboard.goalEta", { date: formatDate(g.eta) }) : g.needed_per_month ? t("dashboard.goalNeeded", { amount: formatEur(g.needed_per_month) }) : `${g.progress_pct ?? 0}%`}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={Target} title={t("dashboard.noGoals")} text={t("dashboard.noGoalsText")}
              action={<Button asChild variant="outline"><Link to="/goals">{t("goals.setFirst")}</Link></Button>} />
          )}
        </Panel>
      </div>
    </>
  );
}

/** Accounts and positions the net worth leaves out, by name: a currency without a rate, or no price. Never a silent 0. */
function NotInTotal({ items }: { items: Unvalued[] }) {
  if (!items.length) return null;
  const shown = items.slice(0, 3);
  const list = (
    <>
      {shown.map((u, i) => (
        <span key={`${u.kind}-${u.name}-${u.currency}`}>
          {i > 0 && ", "}
          <Link to={u.kind === "position" ? "/portfolio" : "/accounts"} className="tap-target text-foreground underline underline-offset-2 hover:no-underline">{displayName(u.name)}</Link>
          {` (${u.reason === "no_price" ? t("dashboard.noPrice") : t("dashboard.noRate", { currency: u.currency ?? "" })})`}
        </span>
      ))}
      {items.length > shown.length && `, +${items.length - shown.length}`}
    </>
  );
  return <p className="mt-2 text-sm text-muted-foreground">{tNode("dashboard.notInTotal", { list })}</p>;
}

/** Bold coloured balance tile with a thick icon (Pluxee-style "benefit" card). */
function BalanceTile({ icon: Icon, label, value, className, to }: { icon: React.ElementType; label: string; value: number; className: string; to: string }) {
  return (
    <Link to={to} className={cn("flex min-w-0 flex-col gap-3 rounded-md border border-transparent px-3.5 py-3 transition-colors hover:border-input focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-card", className)}>
      <span className="flex items-center gap-2 text-sm font-medium text-muted-foreground"><Icon className="h-[18px] w-[18px]" aria-hidden /> {label}</span>
      <span className="stat-number truncate text-lg sm:text-xl">{formatEur(value)}</span>
    </Link>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Where the money came from and where it went (Sankey), for the last 30 days, 90 days or year. */
function CashflowPanel() {
  const [days, setDays] = useState("90");
  const q = useFinance<CashflowData>("dashboard.cashflow", { days: Number(days) }, { placeholderData: (prev) => prev });
  const empty = q.data && !q.data.income.length && !q.data.expenses.length;
  return (
    <Panel title={t("cashflow.title")} description={q.data ? t("cashflow.subtitle", { from: formatDate(q.data.from), to: formatDate(q.data.to) }) : undefined}
      action={
        <NativeSelect aria-label={t("cashflow.period")} className="h-9 w-auto" value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="30">{t("accounts.days30")}</option>
          <option value="90">{t("accounts.days90")}</option>
          <option value="365">{t("accounts.year")}</option>
        </NativeSelect>
      }>
      {q.isLoading ? <LoadingRows rows={4} /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={() => q.refetch()} />
        : empty ? <EmptyState icon={Wallet} title={t("cashflow.empty")} text={t("cashflow.emptyText")} />
        : <CashflowSankey data={q.data} />}
    </Panel>
  );
}

export default Dashboard;
