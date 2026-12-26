// The charts' numbers and layout, without a browser: fixed colours per asset class, "Other", scales that don't
// exaggerate, and a cash-flow chart whose labels sit beside their own bars.
import { check, done } from "../../server/test/harness";
import { OTHER_COLOR, assetClassColor, breakdownRows, moneyScale, moneyTicks, monthTick, timeTicks } from "../lib/chart-data";
import { LABEL_H, flowColumns, foldSmall, type Flow } from "../lib/cashflow-layout";
import { activate } from "../i18n";

(globalThis as { document?: unknown }).document = { documentElement: {} };
await activate("en");
// Always the same "random" numbers, so a failure can be repeated.
let seed = 7;
const rnd = (a: number, b: number) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };

// ---- One colour per asset class
const CLASSES = ["cash", "crypto", "stock", "etf", "fund", "bond", "gold", "silver"];
check("every class has its own colour", new Set(CLASSES.map(assetClassColor)).size === 8 && !CLASSES.map(assetClassColor).includes(OTHER_COLOR), CLASSES.map(assetClassColor));
check("other and unknown classes are grey", assetClassColor("other") === OTHER_COLOR && assetClassColor("wine") === OTHER_COLOR, null);
const small = breakdownRows({ cash: 10, gold: 90 }, true), big = breakdownRows({ cash: 900, gold: 90, etf: 50 }, true);
check("a class keeps its colour whatever its share", ["cash", "gold"].every((k) => small.find((r) => r.key === k)!.color === big.find((r) => r.key === k)!.color), [small, big]);

// ---- At most six colours; the rest is "Other", by name
const many = breakdownRows({ cash: 500, gold: 90, etf: 300, stock: 200, crypto: 100, fund: 9, bond: 8, silver: 2, other: 40 }, true);
check("six rows, Other last", many.length === 6 && many[5].key === "other" && many[5].color === OTHER_COLOR, many);
check("nothing is lost in Other, and it says what is in it", many[5].value === 59 && many[5].parts?.join() === "fund,bond,silver", many[5]);
check("the total stays the same", many.reduce((s, r) => s + r.value, 0) === 1249, null);
check("the class “other” is last even when it is big", breakdownRows({ cash: 5, other: 100 }, true).map((r) => r.key).join() === "cash,other", null);
const platforms = breakdownRows(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`P${i}`, 90 - i])), false);
check("platforms: six colours at most too", platforms.length === 6 && new Set(platforms.map((r) => r.color)).size === 6 && platforms[5].parts?.length === 4, platforms);
const debt = breakdownRows({ etf: 1000, cash: -200, gold: 0 }, true);
check("a debt is listed without a share, nothing is left out silently", debt.map((r) => `${r.key}:${r.share}`).join() === "etf:100,cash:null", debt);
const shares = breakdownRows({ a: 1, b: 1, c: 1 }, false).map((r) => r.share!);
check("shares add up to 100", shares.reduce((a, b) => a + b, 0) === 100 && breakdownRows({ a: 48.17, b: 26.14, c: 15.27, d: 10.42 }, false).reduce((s, r) => s + r.share!, 0) === 100, shares);

// ---- Money scale: a small move looks small, and the ticks are round
const height = (vals: number[]) => { const s = moneyScale(vals); return (Math.max(...vals) - Math.min(...vals)) / (s.domain[1] - s.domain[0]); };
check("a 1% wiggle fills a tenth of the height at most", height([24000, 24240, 24100]) <= 0.1, height([24000, 24240, 24100]));
check("a doubling fills most of it", height([10000, 15000, 20000]) >= 0.5, height([10000, 15000, 20000]));
// Ticks at whole multiples of 1, 2, 2.5 or 5 times a power of ten.
const round = (ticks: number[]) => {
  const step = ticks[1] - ticks[0], m = step / 10 ** Math.floor(Math.log10(step) + 1e-9);
  return [1, 2, 2.5, 5].some((x) => Math.abs(m - x) < 1e-6) && ticks.every((x) => Math.abs(x / step - Math.round(x / step)) < 1e-6);
};
let ok = true; const why: unknown[] = [];
for (let i = 0; i < 400; i++) {
  const base = rnd(-3, 5) * 10 ** rnd(0, 6); const vals = Array.from({ length: 12 }, () => base * (1 + rnd(-0.3, 0.3)));
  const s = moneyScale(vals);
  const fine = s.domain[0] <= Math.min(...vals) && s.domain[1] >= Math.max(...vals) && s.ticks.length >= 3 && s.ticks.length <= 8 && s.ticks[0] === s.domain[0] && s.ticks.at(-1) === s.domain[1] && round(s.ticks);
  if (!fine) { ok = false; why.push([vals, s]); }
}
check("no value is cut off, 3 to 8 round ticks from end to end (400 random series)", ok, why[0]);
check("an account at zero gets a scale too", moneyScale([0, 0]).domain[1] > 0 && moneyScale([0, 0]).domain[0] === 0, moneyScale([0, 0]));
check("near zero it starts at zero", moneyScale([200, 900]).domain[0] === 0 && moneyScale([-900, -200]).domain[1] === 0, [moneyScale([200, 900]), moneyScale([-900, -200])]);

check("bars start at zero", moneyScale([2000, 2100], { fromZero: true }).domain[0] === 0 && moneyScale([-50, 300], { fromZero: true }).domain[0] < 0, moneyScale([2000, 2100], { fromZero: true }));
const labels = (vals: number[]) => { const { ticks } = moneyScale(vals); return ticks.map(moneyTicks(ticks)); };
check("no two ticks read the same", [[1000, 1900], [12000, 13000], [24000, 24240], [1.2e6, 1.4e6], [3, 9]].every((v) => new Set(labels(v)).size === labels(v).length), [[1000, 1900], [12000, 13000], [3, 9]].map(labels));
check("one style per axis", labels([9000, 13000]).every((x) => /k$/.test(x)) && labels([1000, 1900]).every((x) => !/k$/.test(x)), [labels([9000, 13000]), labels([1000, 1900])]);

// ---- Time: by date, not by point
const day = (s: string) => Date.parse(`${s}T00:00:00Z`);
const quarter = timeTicks(day("2026-09-28"), day("2026-12-26")), year = timeTicks(day("2026-01-10"), day("2026-12-26")), years = timeTicks(day("2019-03-10"), day("2026-12-26"));
check("a quarter: days evenly apart", !quarter.months && quarter.ticks.length >= 4 && quarter.ticks.length <= 7 && new Set(quarter.ticks.slice(1).map((x, i) => x - quarter.ticks[i])).size === 1, quarter);
check("a year: first days of months", year.months && year.ticks.length >= 4 && year.ticks.length <= 7 && year.ticks.every((x) => new Date(x).getUTCDate() === 1), year.ticks.map((x) => new Date(x).toISOString()));
check("many years: still at most 7 ticks", years.months && years.ticks.length <= 7 && years.ticks.length >= 4, years.ticks.length);
check("a month tick can't be read as a day", monthTick("2026-07") === "Jul ’26", monthTick("2026-07"));
await activate("bg");
check("Bulgarian months by name", monthTick("2026-07") === "юли ’26" && monthTick("2026-09") === "сеп ’26", monthTick("2026-09"));
await activate("en");

// ---- Cash flow: small categories together, labels beside their bars
const flow = (key: string, value: number): Flow => ({ key, label: key, value, color: "x" });
const folded = foldSmall([flow("rent", 900), flow("food", 300), flow("a", 20), flow("b", 15), flow("c", 5)], "Other");
check("under 3% goes into Other", folded.map((f) => f.key).join() === "rent,food,other" && folded[2].value === 40 && folded[2].parts?.join() === "a,b,c", folded);
check("a single small one keeps its name", foldSmall([flow("rent", 900), flow("a", 20)], "Other").map((f) => f.key).join() === "rent,a", null);
const nine = foldSmall(Array.from({ length: 9 }, (_, i) => flow(`k${i}`, 100 - i)), "Other");
check("six at most, then Other", nine.length === 7 && nine[6].key === "other" && nine[6].value === 94 + 93 + 92, nine);
check("the server's own rest joins Other", foldSmall([flow("rent", 900), flow("__other", 200), flow("a", 5)], "Other").map((f) => `${f.key}:${f.value}`).join() === "rent:900,other:205", null);

let worst = 0, overlap = Infinity, outside = 0, bars = 0;
for (let i = 0; i < 300; i++) {
  const left = Array.from({ length: Math.ceil(rnd(0, 6)) }, (_, n) => flow(`l${n}`, 10 ** rnd(0, 4))), sum = left.reduce((s, f) => s + f.value, 0);
  const parts = Array.from({ length: Math.ceil(rnd(0, 8)) }, () => rnd(0.02, 1)), whole = parts.reduce((a, b) => a + b, 0);
  const { columns, height: h } = flowColumns([left, parts.map((p, n) => flow(`r${n}`, (p / whole) * sum))], sum);
  for (const col of columns) col.forEach((n, j) => {
    const centre = n.y + n.h / 2;
    worst = Math.max(worst, Math.abs(n.labelY - centre)); bars += 1;
    if (j) overlap = Math.min(overlap, n.labelY - col[j - 1].labelY, n.y - (col[j - 1].y + col[j - 1].h) + LABEL_H);
    if (n.labelY - LABEL_H / 2 < -0.5 || n.labelY + LABEL_H / 2 > h + 0.5) outside += 1;
  });
}
check("every label is at the middle of its own bar (300 random charts)", worst < 0.01 && bars > 1500, { worst, bars });
check("labels never overlap", overlap >= LABEL_H - 0.01, overlap);
check("labels never leave the chart", outside === 0, outside);

done();
