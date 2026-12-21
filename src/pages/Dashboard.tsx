import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { AlertTriangle, Bell, CalendarClock, CheckCircle2, MessageSquare, PieChart, Target, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useFinance } from "@/lib/api";
import { useAiStatus } from "@/lib/ai-status";
import type { Overview } from "@/lib/finance-types";
import { formatDate, formatEur, formatPeriod, formatRelative, formatToday, maskAmounts, PROVIDER_LABEL } from "@/lib/format";
import { Change, EmptyState, ErrorState, LoadingRows, Money, NativeSelect, Panel, ProgressBar } from "@/components/finance/ui";
import { CashflowSankey, type CashflowData } from "@/components/finance/CashflowSankey";
import { Breakdown, NetWorthChart } from "@/components/finance/charts";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/contexts/AuthContext";
import { HideValuesToggle } from "@/components/HideValuesToggle";
import { t, tNode } from "@/i18n";
import { translateApiError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useOnboarding, type OnboardingStatus } from "@/lib/onboarding";
import { DemoBanner, GettingStarted, StartHereExtras, WelcomeGuide } from "@/components/onboarding/Onboarding";

/**
 * Dashboard: one question answered first — "what am I worth now, and what changed" —
 * then what needs attention today (issues, due investments, alerts, budget).
 */
const Dashboard = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const q = useFinance<Overview>("dashboard.overview");
  const ob = useOnboarding();
  const ai = useAiStatus();
  const aiMissing = !!ai.data && !ai.data.configured;
  const today = formatToday();

  return (
    <main className="mx-auto w-full max-w-6xl px-4 pb-16 pt-16 sm:px-6 md:pt-8 lg:px-8">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm capitalize text-muted-foreground">{today}</p>
          <h1 className="mt-1 text-2xl font-semibold leading-tight tracking-[-0.025em] sm:text-3xl">
            {user?.name ? t("home.greetingName", { name: user.name }) : t("home.greeting")}
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => navigate(aiMissing ? "/settings#ai" : "/assistant")}>
            <MessageSquare /> {t(aiMissing ? "dashboard.setUpAssistant" : "dashboard.askAssistant")}
          </Button>
        </div>
      </header>

      {q.isLoading && <DashboardSkeleton />}
      {q.error && <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel>}
      {q.data && <DashboardBody data={q.data} onboarding={ob.data} />}
    </main>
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

function DashboardBody({ data, onboarding: ob }: { data: Overview; onboarding?: OnboardingStatus }) {
  const nw = data.net_worth;
  const history = [...data.history];
  // Show today's live figure as the last point of the chart.
  const todayIso = new Date().toISOString().slice(0, 10);
  if (!history.length || history[history.length - 1].date !== todayIso) {
    history.push({ date: todayIso, total: nw.total_eur, cash: nw.cash_eur, investments: nw.investments_eur });
  }
  const isEmpty = nw.total_eur === 0 && !data.history.length;
  const m = data.month;
  const due = data.upcoming_investments.filter((i) => !i.done);
  // Onboarding: the guide while the account is empty, the checklist after; neither while the demo is loaded. A guide
  // opened again by hand (`reopened`, from Start here or the checklist) shows whatever the account holds, and the
  // checklist waits until it is closed.
  const guide = !!ob && !ob.state.done && (!!ob.state.reopened || (ob.empty && !ob.demo.loaded));
  const checklist = !!ob && !guide && !ob.empty && !ob.demo.loaded && !ob.state.checklist_hidden;

  return (
    <div className="space-y-4">
      {ob?.demo.loaded && <DemoBanner />}
      {guide && <WelcomeGuide key="guide" status={ob} />}
      {checklist && <GettingStarted status={ob} />}
      {/* Attention first: broken connections */}
      {data.issues.map((c) => (
        <Notice key={c.id} tone={c.status === "active" ? "warn" : "error"} icon={AlertTriangle} to="/import" action={t("import.title")}>
          {`${PROVIDER_LABEL[c.provider] ?? c.provider} ${c.name}: ${c.status === "expired" ? t("dashboard.accessExpired") : translateApiError(c.last_error) || t("dashboard.syncError")}.`}
        </Notice>
      ))}

      {/* The one bold element: net worth */}
      <section className="card-hero rounded-xl border border-border bg-card" aria-labelledby="nw-title">
        <div className="grid gap-6 p-4 sm:p-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0">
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
              <span className="text-muted-foreground">{t("dashboard.updated", { when: formatRelative(data.last_sync) })}</span>
            </div>
            <div className="mt-4">
              {history.length > 1 ? <NetWorthChart data={history} /> : (
                <p className="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                  {t("dashboard.chartStarts")}
                </p>
              )}
            </div>
          </div>
          <div className="space-y-4 lg:border-l lg:border-border lg:pl-6">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-1 2xl:grid-cols-2">
              <BalanceTile icon={Wallet} label={t("dashboard.cash")} value={nw.cash_eur} className="bg-secondary text-foreground" to="/accounts" />
              <BalanceTile icon={PieChart} label={t("dashboard.investments")} value={nw.investments_eur} className="bg-secondary text-foreground" to="/portfolio" />
            </div>
            <Breakdown data={nw.by_class} total={nw.total_eur} stack />
          </div>
        </div>
        {isEmpty && (
          <div className="border-t border-border px-4 py-4 sm:px-6">
            <p className="text-sm text-muted-foreground">
              {tNode("dashboard.noData", {
                connect: <Link to="/import?kind=transactions" className="text-primary underline-offset-4 hover:underline">{t("dashboard.noDataImport")}</Link>,
                manual: <Link to="/portfolio" className="text-primary underline-offset-4 hover:underline">{t("dashboard.noDataManual")}</Link>,
              })}
            </p>
          </div>
        )}
      </section>

      <CashflowPanel />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title={<span className="capitalize">{formatPeriod(m.period)}</span>} action={<Link to="/budget" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{t("dashboard.budget")}</Link>}>
          <dl className="space-y-2 text-sm">
            <Row label={t("common.income")}><Money value={m.income_eur} /></Row>
            <Row label={t("common.expenses")}><Money value={m.expenses_eur} /></Row>
            <Row label={t("dashboard.left")}><Money value={m.income_eur - m.expenses_eur} tone="auto" /></Row>
          </dl>
          {m.budget_eur > 0 ? (
            <div className="mt-4 space-y-1.5">
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{t("dashboard.budget")}</span><span className="stat-number">{formatEur(m.expenses_eur)} / {formatEur(m.budget_eur)}</span>
              </div>
              <ProgressBar value={m.expenses_eur} max={m.budget_eur} label={t("dashboard.budgetUsed")} />
            </div>
          ) : (
            <p className="mt-4 text-xs text-muted-foreground">{t("dashboard.setBudget")}</p>
          )}
        </Panel>

        <Panel title={t("dashboard.investmentsThisMonth")} action={<Link to="/recurring" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{t("common.all")}</Link>}>
          {data.upcoming_investments.length ? (
            <ul className="space-y-2.5">
              {data.upcoming_investments.map((i) => (
                <li key={i.id} className="flex items-center gap-3 text-sm">
                  {i.done ? <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-label={t("dashboard.done")} /> : <CalendarClock className="h-4 w-4 shrink-0 text-primary" aria-label={t("dashboard.upcoming")} />}
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate font-medium", i.done && "text-muted-foreground line-through")}>{i.name}</span>
                    <span className="text-xs text-muted-foreground">{i.platform}, {formatDate(i.due_date)}</span>
                  </span>
                  <Money value={i.amount} currency={i.currency} />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={CalendarClock} title={t("dashboard.noRecurring")} text={t("dashboard.noRecurringText")}
              action={<Button asChild variant="outline"><Link to="/recurring">{t("recurring.addFirst")}</Link></Button>} />
          )}
          {due.length > 0 && <p className="mt-3 text-xs text-muted-foreground">{t("dashboard.dueLeft", { count: due.length })}</p>}
        </Panel>

        <Panel title={t("dashboard.latestAlerts")} action={<Link to="/alerts" className="tap-target text-sm text-primary underline-offset-4 hover:underline">{data.notifications_unread ? t("dashboard.newCount", { count: data.notifications_unread }) : t("common.all")}</Link>}>
          {data.latest_notifications.length ? (
            <ul className="space-y-3">
              {data.latest_notifications.map((n) => (
                <li key={n.id} className="text-sm">
                  <div className="flex items-start gap-2">
                    {!n.read_at && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" aria-label={t("dashboard.unread")} />}
                    <div className="min-w-0">
                      <p className="font-medium leading-snug">{maskAmounts(n.title)}</p>
                      <p className="text-xs text-muted-foreground">{formatRelative(n.created_at)}</p>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={Bell} title={t("dashboard.noAlerts")} text={t("dashboard.noAlertsText")}
              action={<Button asChild variant="outline"><Link to="/alerts">{t("alerts.setUpCta")}</Link></Button>} />
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title={t("dashboard.byPlatform")}>
          <Breakdown data={nw.by_platform} labels={{}} total={nw.total_eur} />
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

      {isEmpty && !guide && (
        <Panel>
          {/* Banks: a bank statement is the first step (manual import only for now). */}
          <EmptyState icon={Wallet} title={t("dashboard.startHere")}
            text={t("dashboard.startHereTextImport")}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>
                <Button asChild variant="outline"><Link to="/import?kind=holdings">{t("import.positionsCta")}</Link></Button>
                {ob && <div className="basis-full"><StartHereExtras status={ob} /></div>}
              </div>
            } />
        </Panel>
      )}
    </div>
  );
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

function Notice({ tone, icon: Icon, children, to, action }: { tone: "warn" | "error"; icon: React.ElementType; children: React.ReactNode; to: string; action: string }) {
  return (
    <div role="status" className={cn("flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 text-sm",
      tone === "error" ? "border-destructive/40 bg-destructive/10" : "border-warning/40 bg-warning/10")}>
      <Icon className={cn("h-5 w-5 shrink-0", tone === "error" ? "text-destructive" : "text-warning")} aria-hidden />
      <p className="min-w-0 flex-1">{children}</p>
      <Button asChild variant="outline" size="sm"><Link to={to}>{action}</Link></Button>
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
