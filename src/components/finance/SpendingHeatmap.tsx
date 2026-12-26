// Spending by day for the month opened on the Budget page: a calendar (Monday first), one square per day,
// the stronger the colour (darker in the light theme, brighter in the dark one) the more was spent; grey = nothing.
// Data: budget.month's daily (money out, no transfers, nothing pending). A day can be below zero: more came back than
// was spent. It counts in the month's total like every other day and gets a green edge.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formatEur, todayIso, toNumber } from "@/lib/format";
import { intlLocale, t } from "@/i18n";
import { Panel } from "@/components/finance/ui";

const DAY = 864e5;
const parseDay = (s: string) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const weekdayIndex = (d: Date) => (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6

interface Cell { key: string; date: Date; day: number; spent: number; count: number; level: number; future: boolean }

function buildMonth(month: string, daily: { date: string; spent: number; count?: number }[]) {
  const first = parseDay(`${month}-01`);
  const byDay = new Map(daily.map((d) => [String(d.date).slice(0, 10), { spent: toNumber(d.spent) ?? 0, count: Number(d.count) || 0 }]));
  // Levels 1-4 by quartile of the month's days with spending, so one big day doesn't wash out the rest.
  const values = [...byDay.values()].map((v) => v.spent).filter((v) => v > 0).sort((a, b) => a - b);
  const max = values[values.length - 1] ?? 0;
  const at = (p: number) => values[Math.floor(p * (values.length - 1))] ?? 0;
  const [q1, q2, q3] = [at(0.25), at(0.5), at(0.75)];
  const level = (v: number) => {
    if (v <= 0) return 0;
    if (values.length < 4) return Math.max(1, Math.ceil((v / max) * 4));
    return v > q3 ? 4 : v > q2 ? 3 : v > q1 ? 2 : 1;
  };
  const today = todayIso();
  const cells: Cell[] = [];
  for (let d = first; d.getUTCMonth() === first.getUTCMonth(); d = new Date(d.getTime() + DAY)) {
    const key = isoDay(d);
    const v = byDay.get(key);
    cells.push({ key, date: d, day: d.getUTCDate(), spent: v?.spent ?? 0, count: v?.count ?? 0, level: level(v?.spent ?? 0), future: key > today });
  }
  const active = cells.filter((c) => c.spent > 0);
  return { cells, lead: weekdayIndex(first), total: cells.reduce((s, c) => s + c.spent, 0), activeDays: active.length };
}

const color = (level: number) => (level ? `hsl(var(--heat-${level}))` : "hsl(var(--secondary))");

export function SpendingHeatmap({ month, daily }: { month: string; daily: { date: string; spent: number; count?: number }[] }) {
  const model = useMemo(() => buildMonth(month, daily), [month, daily]);
  const [selected, setSelected] = useState<number | null>(null);
  const cellRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const lastPast = model.cells.map((c) => !c.future).lastIndexOf(true);

  // A new month starts on its last day so far.
  useEffect(() => { setSelected(lastPast >= 0 ? lastPast : null); }, [model, lastPast]);

  const dayFmt = useMemo(() => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }), []);
  const weekdayFmt = useMemo(() => new Intl.DateTimeFormat(intlLocale(), { weekday: "short", timeZone: "UTC" }), []);
  const describe = (c: Cell) => c.spent > 0
    ? t("budget.heatmap.day", { date: dayFmt.format(c.date), amount: formatEur(c.spent), count: c.count || 1 })
    : t(c.spent < 0 ? "budget.heatmap.back" : "budget.heatmap.none", { date: dayFmt.format(c.date), amount: formatEur(-c.spent) });

  const move = (e: KeyboardEvent, i: number) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (step === undefined && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const next = e.key === "Home" ? 0 : e.key === "End" ? lastPast : Math.min(Math.max(i + (step ?? 0), 0), lastPast);
    setSelected(next);
    cellRefs.current[next]?.focus();
  };

  const sel = selected !== null ? model.cells[selected] : null;
  const last = model.cells[model.cells.length - 1];

  return (
    <Panel title={t("budget.heatmap.title")} description={t("budget.heatmap.text")}>
      {/* Side by side only when both fit: with the menu open, a window of 800 px has room for one. */}
      <div className="flex flex-wrap items-start gap-6">
        <div className="min-w-0 max-w-[26rem] flex-[1_1_20rem]">
          <div className="mb-1.5 grid grid-cols-7 gap-1.5 text-center text-[11px] text-muted-foreground" aria-hidden>
            {[0, 1, 2, 3, 4, 5, 6].map((r) => <span key={r}>{weekdayFmt.format(new Date(Date.UTC(2024, 0, 1 + r)))}</span>)}
          </div>
          <div role="group" aria-label={t("budget.heatmap.label", { from: dayFmt.format(model.cells[0].date), to: dayFmt.format(last.date) })}
            className="grid grid-cols-7 gap-1.5">
            {model.cells.map((c, i) => c.future ? (
              <span key={c.key} aria-hidden className="flex aspect-square items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground"
                style={i === 0 ? { gridColumnStart: model.lead + 1 } : undefined}>{c.day}</span>
            ) : (
              <button
                key={c.key}
                ref={(el) => { cellRefs.current[i] = el; }}
                type="button"
                tabIndex={i === selected ? 0 : -1}
                aria-label={describe(c)}
                aria-pressed={i === selected}
                title={describe(c)}
                onClick={() => setSelected(i)}
                onFocus={() => setSelected(i)}
                onKeyDown={(e) => move(e, i)}
                className={`flex aspect-square items-center justify-center rounded-md text-xs font-medium ring-offset-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-pressed:ring-2 aria-pressed:ring-foreground/70 text-foreground heat-${c.level} ${c.spent < 0 ? "border-2 border-success" : ""}`}
                style={{ backgroundColor: color(c.level), ...(i === 0 ? { gridColumnStart: model.lead + 1 } : {}) }}
              >{c.day}</button>
            ))}
          </div>
        </div>

        <div className="min-w-0 flex-[1_1_14rem] space-y-3">
          <p className="min-h-5 text-sm font-medium text-foreground" aria-live="polite">{sel ? describe(sel) : ""}</p>
          {model.activeDays > 0 && (
            <p className="text-sm text-muted-foreground">{t("budget.heatmap.summary", { amount: formatEur(model.total), count: model.activeDays })}</p>
          )}
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground" role="img" aria-label={t("budget.heatmap.legend")}>
            <span aria-hidden>{t("budget.heatmap.less")}</span>
            {[0, 1, 2, 3, 4].map((l) => <span key={l} aria-hidden className="h-3 w-3 rounded-[3px]" style={{ backgroundColor: color(l) }} />)}
            <span aria-hidden>{t("budget.heatmap.more")}</span>
          </div>
          <p className="text-xs text-muted-foreground">{t("budget.heatmap.hint")}</p>
        </div>
      </div>
    </Panel>
  );
}
