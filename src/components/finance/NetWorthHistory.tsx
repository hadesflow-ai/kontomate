import { useState } from "react";
import { NetWorthChart } from "@/components/finance/charts";
import { Change, ErrorState } from "@/components/finance/ui";
import { useFinance } from "@/lib/api";
import type { Overview } from "@/lib/finance-types";
import { formatDate, formatEur } from "@/lib/format";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

const RANGES = [["1m", 30], ["3m", 90], ["1y", 365], ["all", Infinity]] as const;
const DAY = 864e5;
const time = (p: { date: string }) => Date.parse(`${String(p.date).slice(0, 10)}T00:00:00Z`);

/** The net-worth chart with a choice of period, and what it shows in words: the first amount, today's and the change. */
export function NetWorthHistory({ history }: { history: Overview["history"] }) {
  const [range, setRange] = useState<(typeof RANGES)[number][0]>("1y");
  // The dashboard brings a year; everything only when asked for.
  const all = useFinance<Overview>("dashboard.overview", { days: 36500 }, { enabled: range === "all" });
  const today = time(history[history.length - 1]);
  const days = RANGES.find(([k]) => k === range)![1];
  const points = range === "all" ? all.data?.history ?? history : history.filter((p) => time(p) >= today - days * DAY);
  // A period with one point has no line: the year instead.
  const shown = points.length > 1 ? points : history;
  const first = shown[0], last = shown[shown.length - 1];
  const change = last.total - first.total;

  return (
    <>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground" aria-live="polite">
          {t("chart.since", { date: formatDate(first.date), amount: formatEur(first.total), today: formatEur(last.total) })}
          <Change className="text-xs" eur={change} pct={first.total > 0 ? (change / first.total) * 100 : null} />
        </p>
        {/* A month of days or less: every period would show the same. */}
        {today - time(history[0]) > 31 * DAY && (
          <div role="group" aria-label={t("chart.range")} className="flex rounded-md bg-secondary p-0.5">
            {RANGES.map(([k]) => (
              <button key={k} type="button" aria-pressed={k === range} aria-label={k === "all" ? undefined : t(`chart.range.${k}Long`)} onClick={() => setRange(k)}
                className={cn("h-8 min-w-11 rounded-sm px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-10",
                  k === range ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                {t(`chart.range.${k}`)}
              </button>
            ))}
          </div>
        )}
      </div>
      {/* As high as the tiles beside it need: the chart takes the room that is left. */}
      <div className="relative mt-2 min-h-[220px] flex-1" aria-busy={range === "all" && all.isLoading}>
        {range === "all" && all.error && !all.data
          ? <ErrorState error={all.error} onRetry={() => all.refetch()} />
          : <div className="absolute inset-0"><NetWorthChart data={shown} /></div>}
      </div>
    </>
  );
}
