// Cash flow as a Sankey diagram (Dashboard): income categories on the left flow into one "cash flow" node,
// which flows out to the expense categories and what was left (surplus) on the right. When more went out than
// came in, the difference comes in on the left as "from savings". On phones (narrower than MIN_WIDTH) it has two
// columns: all money in as one bar on the left flowing straight into the categories, labelled on the right, with
// the income sources listed under it. Plain SVG, no chart library; small categories are drawn together as "Other",
// and the layout (src/lib/cashflow-layout.ts) keeps every label at its own bar. The lists under the chart are the
// text alternative and name every category.
import { useEffect, useMemo, useRef, useState } from "react";
import { flowColumns, foldSmall, type Flow, type PlacedFlow } from "@/lib/cashflow-layout";
import { formatEur, SERIES_COLORS } from "@/lib/format";
import { displayName } from "@/lib/seed-names";
import { t } from "@/i18n";

export interface CashflowData {
  from: string;
  to: string;
  income_eur: number;
  expenses_eur: number;
  net_eur: number;
  /** What expense categories got back beyond what was spent in them: money in. */
  refunds_eur?: number;
  /** The same for income: money that went out again. */
  returned_eur?: number;
  income: { name: string | null; eur: number }[];
  expenses: { name: string | null; eur: number }[];
}

const INCOME = "hsl(var(--success))";
const LOSS = "hsl(var(--destructive))";
/** Expense categories by size, without the green, which is money in and what is left. */
const SPENT = [0, 1, 3, 4, 5, 6].map((i) => SERIES_COLORS[i]);
const NODE_W = 12;
const MIN_WIDTH = 560;

const nameOf = (name: string | null) =>
  name === "__other" ? t("cashflow.other") : name ? displayName(name) : t("cashflow.uncategorised");

/** A band between two vertical segments, curved in the middle. */
const band = (x0: number, y0: number, x1: number, y1: number, h: number) => {
  const xm = (x0 + x1) / 2;
  return `M${x0},${y0} C${xm},${y0} ${xm},${y1} ${x1},${y1} L${x1},${y1 + h} C${xm},${y1 + h} ${xm},${y0 + h} ${x0},${y0 + h} Z`;
};

const tooltip = (n: Flow) => `${n.parts?.length ? t("chart.otherOf", { names: n.parts.join(", ") }) : n.label}: ${formatEur(n.value)}`;

export function CashflowSankey({ data }: { data: CashflowData }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { moneyIn, moneyOut, left, right } = useMemo(() => {
    const refunds = Number(data.refunds_eur ?? 0), returned = Number(data.returned_eur ?? 0);
    const rows = (list: CashflowData["income"], side: string, color: (i: number) => string): Flow[] =>
      list.map((r, i) => ({ key: r.name === "__other" ? "__other" : `${side}-${i}`, label: nameOf(r.name), value: Number(r.eur), color: color(i) }));
    const income = rows(data.income, "in", () => INCOME), expenses = rows(data.expenses, "out", (i) => SPENT[i % SPENT.length]);
    const alsoIn: Flow[] = [
      ...(refunds > 0 ? [{ key: "refunds", label: t("cashflow.refunds"), value: refunds, color: INCOME }] : []),
      ...(data.net_eur < 0 ? [{ key: "savings", label: t("cashflow.fromSavings"), value: -data.net_eur, color: LOSS }] : []),
    ];
    const alsoOut: Flow[] = [
      ...(returned > 0 ? [{ key: "returned", label: t("cashflow.returned"), value: returned, color: "hsl(var(--chart-8))" }] : []),
      ...(data.net_eur > 0 ? [{ key: "surplus", label: t("cashflow.surplus"), value: data.net_eur, color: INCOME }] : []),
    ];
    const folded = foldSmall(expenses, t("cashflow.other")).map((f, i) => (f.key === "other" ? f : { ...f, color: SPENT[i] }));
    return {
      moneyIn: [...income, ...alsoIn], moneyOut: [...expenses, ...alsoOut],
      left: [...foldSmall(income, t("cashflow.other"), INCOME), ...alsoIn], right: [...folded, ...alsoOut],
    };
  }, [data]);

  // Both sides add up to the same: refunds and savings come in, what is paid back or left goes out.
  const total = Math.max(left.reduce((s, n) => s + n.value, 0), right.reduce((s, n) => s + n.value, 0));
  const wide = width >= MIN_WIDTH;
  const label = (n: PlacedFlow, x: number, end: boolean, room: number) => {
    const max = Math.max(8, Math.floor(room / 7.2));
    return (
      <text key={`t-${n.key}`} x={x} y={n.labelY} textAnchor={end ? "end" : "start"} className="pointer-events-none fill-foreground text-[12px]">
        <tspan x={x} dy="-0.2em" fontWeight={500}>{n.label.length > max ? `${n.label.slice(0, max - 1)}…` : n.label}</tspan>
        <tspan x={x} dy="1.25em" className="fill-muted-foreground label-mono text-[11px]">{formatEur(n.value)}</tspan>
      </text>
    );
  };
  const bars = (nodes: PlacedFlow[], x: number) => nodes.map((n) => <rect key={n.key} x={x} y={n.y} width={NODE_W} height={n.h} rx={2} fill={n.color}><title>{tooltip(n)}</title></rect>);
  /** Bands from the one bar in the middle (or on the left) to a column, or from a column to it. */
  const bands = (nodes: PlacedFlow[], scale: number, top: number, from: number, to: number, reverse = false) => {
    let at = top;
    return nodes.map((n) => {
      const h = n.value * scale, y = n.labelY - h / 2;
      const d = reverse ? band(from, y, to, at, h) : band(from, at, to, y, h);
      at += h;
      return <path key={`b-${n.key}`} d={d} fill={n.color} opacity={0.17}><title>{tooltip(n)}</title></path>;
    });
  };

  let chart = null;
  if (width > 0 && total > 0) {
    const { columns, height, scale } = flowColumns(wide ? [left, right] : [right], total);
    const barH = total * scale, top = (height - barH) / 2;
    const out = columns[columns.length - 1];
    const labelW = Math.min(170, Math.round(width * 0.48));
    const xBar = wide ? Math.round((width - NODE_W) / 2) : 0;
    const xOut = wide ? width - NODE_W : width - labelW - NODE_W;
    let y = top;
    chart = (
      <svg width={width} height={height} role="img" aria-label={t("cashflow.chartLabel", { income: formatEur(data.income_eur), expenses: formatEur(data.expenses_eur) })}>
        {wide && bands(columns[0], scale, top, NODE_W, xBar, true)}
        {bands(out, scale, top, xBar + NODE_W, xOut)}
        {wide && bars(columns[0], 0)}
        {bars(out, xOut)}
        {wide ? <rect x={xBar} y={top} width={NODE_W} height={barH} rx={2} fill={INCOME} /> : left.map((n, i) => {
          // Phones: the one bar shows its sources, which are listed under the chart.
          const h = n.value * scale, at = y;
          y += h;
          return <rect key={n.key} x={0} y={at} width={NODE_W} height={Math.max(1, h - (i < left.length - 1 ? 1 : 0))} fill={n.color} opacity={n.color === INCOME ? 1 - Math.min(i, 4) * 0.15 : 1} />;
        })}
        {wide && columns[0].map((n) => label(n, NODE_W + 8, false, width / 2 - 80))}
        {wide && label({ key: "node", label: t("cashflow.node"), value: total, color: INCOME, y: top, h: barH, labelY: height / 2 }, xBar + NODE_W + 8, false, width / 4)}
        {out.map((n) => (wide ? label(n, xOut - 8, true, width / 4) : label(n, xOut + NODE_W + 6, false, labelW - 8)))}
      </svg>
    );
  }

  return (
    <div className="space-y-4">
      <div ref={box} className="w-full">{chart}</div>
      {/* The text alternative. On phones the income sources stay visible (the chart shows only their total). */}
      <div className={wide ? "sr-only" : undefined}>
        <FlowList title={t("cashflow.in")} total={data.income_eur} items={moneyIn} />
      </div>
      <div className="sr-only">
        <FlowList title={t("cashflow.out")} total={data.expenses_eur} items={moneyOut} />
      </div>
    </div>
  );
}

function FlowList({ title, total, items }: { title: string; total: number; items: Flow[] }) {
  return (
    <div>
      <p className="mb-2 flex justify-between text-sm font-medium"><span>{title}</span><span className="stat-number">{formatEur(total)}</span></p>
      <ul className="space-y-1.5 text-sm">
        {items.map((n) => (
          <li key={n.key} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: n.color }} aria-hidden />
            <span className="min-w-0 flex-1 truncate">{n.label}</span>
            <span className="stat-number text-muted-foreground">{formatEur(n.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
