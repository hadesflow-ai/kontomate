// Every page of the menu and its tabs, with the demo data: it opens, nothing goes wrong, nothing sticks out sideways,
// and a screen reader finds one main part with one title, and a name for everything there is to use.
import fs from "node:fs";
import path from "node:path";
import { everyPage, root } from "./harness.mjs";

const ROUTES = [...fs.readFileSync(path.join(root, "src", "App.tsx"), "utf8").matchAll(/<Route path="(\/[^"*]*)"/g)].map((m) => m[1]);

/** In the page as a screen reader gets it: something to use that doesn't say what it is. */
const NAMELESS = /- (button|link|combobox|textbox|searchbox|checkbox|radio|switch|slider|spinbutton)(?! ").*/g;

/** What is wrong with the page as it stands. */
const faults = (page) => page.evaluate(() => {
  const found = [], width = document.documentElement.clientWidth, main = document.querySelector("main");
  for (const tag of ["main", "h1"]) {
    const n = document.querySelectorAll(tag).length;
    if (n !== 1) found.push(`${n} <${tag}>, expected one`);
  }
  // The page itself never scrolls sideways (index.css), it cuts off what is too wide: so look for what sticks out,
  // but for what is in a box that scrolls or cuts it off on purpose.
  const boxed = (e) => { for (let box = e.parentElement; box !== main; box = box.parentElement) if (getComputedStyle(box).overflowX !== "visible") return true; return false; };
  const wide = [...main.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > width + 1 || r.left < -1) && !boxed(e); });
  if (wide.length) found.push(`too wide: <${wide[0].tagName.toLowerCase()}> "${wide[0].textContent.slice(0, 60)}"`);
  for (const alert of document.querySelectorAll("main [role=alert]")) found.push(`it says "${alert.textContent}"`);
  return found;
});

async function healthy(app, theme) {
  const { page, problems } = app, wrong = [], missing = new Set(ROUTES);
  if (await page.locator("html.dark").count() !== (theme === "dark" ? 1 : 0)) wrong.push(`the page isn't ${theme}`);
  await everyPage(app, async (name, route) => {
    missing.delete(route);
    const nameless = (await page.locator("body").ariaSnapshot()).match(NAMELESS) ?? [];
    wrong.push(...[...await faults(page), ...nameless.map((line) => `no name for "${line}"`), ...problems.splice(0)].map((what) => `${name} (${route}): ${what}`));
  });
  if (missing.size) wrong.push(`not in the menu: ${[...missing].join(", ")}`);
  if (wrong.length) throw new Error(wrong.join("\n"));
}

export default [375, 1280].flatMap((width) => ["light", "dark"].map((theme) => (
  [`every page at ${width} px, ${theme}`, { data: "demo", ai: true, width, theme }, (app) => healthy(app, theme)]
)));
