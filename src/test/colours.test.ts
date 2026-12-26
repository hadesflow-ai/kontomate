// The colours in src/index.css, measured: text and field edges that everybody can read, and chart colours that any two
// of which can be told apart, also with red-green colour blindness (Machado 2009, as the usual palette checkers do).
import fs from "node:fs";
import { check, done } from "../../server/test/harness";

type Rgb = [number, number, number];
const css = fs.readFileSync("src/index.css", "utf8");
const block = (from: string) => { const s = css.slice(css.indexOf(from)); return s.slice(0, s.indexOf("\n  }")); };
const THEMES = { light: block(":root"), dark: block("  .dark {") };

const hslToRgb = (h: number, s: number, l: number): Rgb => {
  const f = (n: number) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
};
const linear = (c: Rgb) => c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as Rgb;
const luminance = (c: Rgb) => { const [r, g, b] = linear(c); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const lab = ([r, g, b]: Rgb): Rgb => {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};
const BLIND: Record<string, Rgb[]> = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
};
const distance = (a: Rgb, b: Rgb, m?: Rgb[]) => {
  const see = (c: Rgb) => { const l = linear(c); return lab(m ? (m.map((r) => Math.min(1, Math.max(0, r[0] * l[0] + r[1] * l[1] + r[2] * l[2]))) as Rgb) : l); };
  const [x, y] = [see(a), see(b)];
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};

for (const [theme, text] of Object.entries(THEMES)) {
  const token = (name: string): Rgb => {
    const m = new RegExp(`--${name}:\\s*([\\d.]+) ([\\d.]+)% ([\\d.]+)%`).exec(text) ?? new RegExp(`--${name}:\\s*([\\d.]+) ([\\d.]+)% ([\\d.]+)%`).exec(THEMES.light)!;
    return hslToRgb(Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100);
  };
  const atLeast = (what: string, need: number, pairs: [string, Rgb, Rgb][]) => {
    const low = pairs.map(([n, a, b]) => [n, Number(contrast(a, b).toFixed(2))] as const).filter(([, c]) => c < need);
    check(`${theme}: ${what} (${need}:1)`, low.length === 0, low);
  };

  // ---- Texts, on every surface and tint they are used on
  const over = (top: Rgb, share: number, below: Rgb) => top.map((v, i) => v * share + below[i] * (1 - share)) as Rgb;
  const all = (texts: string[], grounds: string[]) => texts.flatMap((a) => grounds.map((b) => [`${a} on ${b}`, token(a), token(b)] as [string, Rgb, Rgb]));
  const tinted = (text: string, tint: string, shares: number[]) => shares.flatMap((s) => ["card", "background"].map((b) =>
    [`${text} on ${tint}/${s} on ${b}`, token(text), over(token(tint), s / 100, token(b))] as [string, Rgb, Rgb]));
  atLeast("text can be read", 4.5, [
    // Placeholders are muted-foreground on background, like every hint
    ...all(["foreground", "muted-foreground"], ["background", "card", "popover", "secondary", "muted", "accent", "sidebar-background", "sidebar-accent"]),
    ...all(["primary-text", "success", "destructive", "warning"], ["background", "card", "muted"]),
    ...tinted("success", "success", [10, 15]), ...tinted("destructive", "destructive", [5, 10]), ...tinted("primary-text", "primary", [5, 10]),
    ...all(["primary-foreground"], ["primary"]), ...all(["destructive-foreground"], ["destructive"]), ...all(["background"], ["foreground"]),
  ]);
  atLeast("the edge of a field, a switch and the focus ring can be seen", 3, all(["input", "ring", "foreground"], ["background", "card"]));
  atLeast("a progress bar can be seen on its track", 3, all(["muted-foreground", "warning", "destructive", "success"], ["muted"]));

  // ---- Charts
  const HUES = [1, 2, 3, 4, 5, 6, 7], hue = (i: number) => token(`chart-${i}`);
  const close: string[] = [];
  for (const i of HUES) for (const j of HUES) if (i < j) {
    const seen = distance(hue(i), hue(j)), blind = Math.min(distance(hue(i), hue(j), BLIND.protan), distance(hue(i), hue(j), BLIND.deutan));
    if (seen < 15 || blind < 8) close.push(`${i}/${j}: ${seen.toFixed(1)}, colour-blind ${blind.toFixed(1)}`);
  }
  check(`${theme}: any two chart colours can be told apart`, close.length === 0, close);
  const greys: string[] = [];
  for (const i of [...HUES, 8]) for (const g of ["chart-8", "chart-other"]) if (`chart-${i}` !== g) {
    const seen = distance(hue(i), token(g)), blind = Math.min(distance(hue(i), token(g), BLIND.protan), distance(hue(i), token(g), BLIND.deutan));
    if (seen < 12 || blind < 6) greys.push(`${i}/${g}: ${seen.toFixed(1)}, colour-blind ${blind.toFixed(1)}`);
  }
  check(`${theme}: silver and “Other” too, as greys`, greys.length === 0, greys);
  atLeast("chart colours on a card", 3, [...HUES, 8].map((i) => [`chart-${i}`, hue(i), token("card")] as [string, Rgb, Rgb]).concat([["chart-other", token("chart-other"), token("card")]]));

  // ---- The spending calendar: the day's number on its square, and steps that go one way
  const ink = theme === "dark" ? { 3: "primary-foreground", 4: "primary-foreground" } : { 4: "white" };
  const day = (l: number): Rgb => { const n = (ink as Record<number, string>)[l]; return n === "white" ? [1, 1, 1] : token(n ?? "foreground"); };
  atLeast("the day on its square", 4.5, [0, 1, 2, 3, 4].map((l) => [`level ${l}`, day(l), token(l ? `heat-${l}` : "secondary")]));
  const steps = [1, 2, 3, 4].map((l) => lab(linear(token(`heat-${l}`)))[0]), dir = theme === "dark" ? 1 : -1;
  check(`${theme}: more spending is always a clear step ${theme === "dark" ? "brighter" : "darker"}`, steps.slice(1).every((v, i) => (v - steps[i]) * dir > 0.06), steps.map((v) => v.toFixed(2)));
}

done();
