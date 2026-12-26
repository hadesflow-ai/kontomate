// Chart building blocks (Recharts) in the app theme; their colours, scales and ticks come from src/lib/chart-data.ts.
// Every chart has its numbers as text too: beside it, or in a list for screen readers.
import { useMemo } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { OTHER_COLOR, assetClassColor, breakdownRows, moneyScale, moneyTicks, monthTick, timeTicks } from "@/lib/chart-data";
import { ASSET_CLASS_LABEL, formatDate, formatEur, formatPeriod, formatShortDate, valuesHidden } from "@/lib/format";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";

// eslint-disable-next-line react-refresh/only-export-components
export { assetClassColor };

const AXIS = { tickLine: false, axisLine: false } as const;
/** Axis ticks give the scale away, so they go blank while amounts are hidden. */
const axisMoney = (ticks: number[]) => (valuesHidden() ? () => "" : moneyTicks(ticks));
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Net worth over time: a line without a fill, because its axis doesn't start at zero, on an axis of real dates. */
export function NetWorthChart({ data, height = 220 }: { data: { date: string; total: number }[]; height?: number }) {
  const { points, money, time } = useMemo(() => {
    const points = data.map((d) => ({ at: Date.parse(`${String(d.date).slice(0, 10)}T00:00:00Z`), total: Number(d.total) }));
    return { points, money: moneyScale(points.map((p) => p.total)), time: timeTicks(points[0]?.at ?? 0, points[points.length - 1]?.at ?? 0) };
  }, [data]);
  return (
    <div style={{ height }} role="img" aria-label={t("chart.netWorthLabel")}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="at" type="number" domain={["dataMin", "dataMax"]} ticks={time.ticks} minTickGap={16} {...AXIS}
            tickFormatter={(v: number) => (time.months ? monthTick(v) : formatShortDate(isoDay(v)))} />
          <YAxis domain={money.domain} ticks={money.ticks} tickFormatter={axisMoney(money.ticks)} width={48} {...AXIS} />
          <Tooltip separator=": " formatter={(v: number) => [formatEur(v), t("common.total")]} labelFormatter={(v: number) => formatDate(isoDay(v))} />
          <Line type="linear" dataKey="total" stroke="hsl(var(--chart-1))" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" dot={false} isAnimationActive={false}
            activeDot={{ r: 5, fill: "hsl(var(--chart-1))", stroke: "hsl(var(--card))", strokeWidth: 3 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function Sparkline({ data, up }: { data: { close: number }[]; up?: boolean }) {
  if (data.length < 2) return <span className="text-xs text-muted-foreground">{t("common.noHistory")}</span>;
  return (
    <div className="h-10 w-28" aria-hidden>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 2, right: 0, left: 0, bottom: 2 }}>
          <YAxis hide domain={["auto", "auto"]} />
          <Area type="monotone" dataKey="close" stroke={up === false ? "hsl(var(--destructive))" : "hsl(var(--success))"} fill="transparent" strokeWidth={2} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Donut + legend list (the list doubles as the accessible text version). Asset classes keep their fixed colour; other
 * breakdowns (platforms, currencies: labels={{}}) are coloured by size. Six colours at most, the rest is "Other".
 */
export function Breakdown({ data, labels = ASSET_CLASS_LABEL, stack }: { data: Record<string, number>; labels?: Record<string, string>; stack?: boolean }) {
  const label = (key: string) => labels[key] ?? displayName(key);
  const rows = breakdownRows(data, labels === ASSET_CLASS_LABEL).map((r) => ({
    ...r, name: r.parts?.length ? t("chart.otherOf", { names: r.parts.map(label).join(", ") }) : r.color === OTHER_COLOR ? t("cashflow.other") : label(r.key),
  }));
  const slices = rows.filter((r) => r.share !== null);
  if (!rows.length) return <p className="py-6 text-center text-sm text-muted-foreground">{t("chart.noBreakdown")}</p>;
  return (
    <div className={cn("flex flex-col items-center gap-4", !stack && "sm:flex-row sm:items-center")}>
      {slices.length > 0 && (
        <div className="h-40 w-40 shrink-0" aria-hidden>
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={slices} dataKey="value" nameKey="name" innerRadius={48} outerRadius={72} stroke="hsl(var(--card))" strokeWidth={2} isAnimationActive={false}>
                {slices.map((r) => <Cell key={r.key} fill={r.color} />)}
              </Pie>
              <Tooltip separator=": " formatter={(v: number) => formatEur(v)} />
            </PieChart>
          </ResponsiveContainer>
        </div>
      )}
      <ul className="w-full space-y-1.5 text-sm">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center gap-2">
            {/* A debt has no slice, so no colour either. */}
            <span className={cn("h-2.5 w-2.5 shrink-0 rounded-sm", r.share === null && "border border-input")} style={{ background: r.color }} aria-hidden />
            <span className="min-w-0 flex-1 truncate" title={r.name}>{r.name}</span>
            <span className="stat-number w-10 shrink-0 text-right text-muted-foreground">{r.share === null ? "" : `${r.share}%`}</span>
            <span className="stat-number shrink-0 text-right">{formatEur(r.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const IN_OUT = [{ key: "income_eur", label: "common.income", color: "hsl(var(--success))" }, { key: "expenses_eur", label: "common.expenses", color: "hsl(var(--chart-1))" }] as const;

export function IncomeExpenseBars({ data, height = 200 }: { data: { period: string; income_eur: number; expenses_eur: number }[]; height?: number }) {
  const scale = moneyScale(data.flatMap((d) => [Number(d.income_eur), Number(d.expenses_eur)]), { fromZero: true });
  return (
    <div>
      <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-hidden>
        {IN_OUT.map((s) => <li key={s.key} className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} /> {t(s.label)}</li>)}
      </ul>
      <div style={{ height }} role="img" aria-label={t("chart.incomeExpensesLabel")}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={2}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="period" tickFormatter={monthTick} {...AXIS} />
            <YAxis domain={scale.domain} ticks={scale.ticks} tickFormatter={axisMoney(scale.ticks)} width={48} {...AXIS} />
            <Tooltip separator=": " labelFormatter={(p: string) => formatPeriod(p)} formatter={(v: number, n: string) => [formatEur(v), t(n === "income_eur" ? "common.income" : "common.expenses")]} />
            {IN_OUT.map((s) => <Bar key={s.key} dataKey={s.key} fill={s.color} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <ul className="sr-only">
        {data.map((d) => <li key={d.period}>{`${formatPeriod(d.period)}: ${t("common.income")} ${formatEur(d.income_eur)}, ${t("common.expenses")} ${formatEur(d.expenses_eur)}`}</li>)}
      </ul>
    </div>
  );
}

export function SimpleBars({ data, height = 180, label }: { data: { label: string; value: number }[]; height?: number; label: string }) {
  const scale = moneyScale(data.map((d) => Number(d.value)), { fromZero: true });
  return (
    <div>
      <div style={{ height }} role="img" aria-label={label}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="label" {...AXIS} />
            <YAxis domain={scale.domain} ticks={scale.ticks} tickFormatter={axisMoney(scale.ticks)} width={48} {...AXIS} />
            <Tooltip separator=": " formatter={(v: number) => [formatEur(v), t("common.total")]} />
            <Bar dataKey="value" fill="hsl(var(--chart-1))" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <ul className="sr-only">{data.map((d) => <li key={d.label}>{`${d.label}: ${formatEur(d.value)}`}</li>)}</ul>
    </div>
  );
}
