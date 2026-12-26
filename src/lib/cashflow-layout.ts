// The cash-flow chart's layout, apart from its drawing (src/components/finance/CashflowSankey.tsx). Every bar gets at
// least the room its two-line label needs, so a label always sits at the middle of its own bar.
export interface Flow {
  key: string;
  label: string;
  value: number;
  color: string;
  /** What "Other" is made of. */
  parts?: string[];
}
export interface PlacedFlow extends Flow { y: number; h: number; labelY: number }

/** A name and an amount under it. */
export const LABEL_H = 34;
const GAP = 6;
/** What everything together is high. */
const FLOW_H = 240;

/** Categories under 3% of the total, and those after the sixth, go into "Other" with the server's own rest ("__other"). */
export function foldSmall(rows: Flow[], other: string, color = "hsl(var(--chart-other))"): Flow[] {
  const total = rows.reduce((s, r) => s + r.value, 0);
  const named = rows.filter((r) => r.key !== "__other").sort((a, b) => b.value - a.value);
  const keep = named.filter((r, i) => i < 6 && r.value >= total * 0.03);
  const rest = rows.filter((r) => !keep.includes(r));
  // One small category alone keeps its name: "Other" would only hide it.
  if (!rest.length || (rest.length === 1 && rest[0].key !== "__other" && keep.length < 6)) return named;
  return [...keep, {
    key: "other", label: other, color, value: rest.reduce((s, r) => s + r.value, 0),
    parts: rest.filter((r) => r.key !== "__other").sort((a, b) => b.value - a.value).map((r) => r.label),
  }];
}

/** Places columns of bars beside each other, each centred in the height the tallest one needs; `scale` is pixels per euro. */
export function flowColumns(columns: Flow[][], total: number): { columns: PlacedFlow[][]; height: number; scale: number } {
  const scale = FLOW_H / (total || 1);
  const bar = (f: Flow) => Math.max(2, f.value * scale);
  const heights = columns.map((col) => col.reduce((s, f) => s + Math.max(LABEL_H, bar(f)), 0) + GAP * Math.max(0, col.length - 1));
  const height = Math.ceil(Math.max(FLOW_H, ...heights));
  return {
    height, scale,
    columns: columns.map((col, i) => {
      let y = (height - heights[i]) / 2;
      return col.map((f) => {
        const h = bar(f), room = Math.max(LABEL_H, h), labelY = y + room / 2;
        y += room + GAP;
        return { ...f, h, y: labelY - h / 2, labelY };
      });
    }),
  };
}
