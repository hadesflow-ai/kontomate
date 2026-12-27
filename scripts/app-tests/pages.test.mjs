// Every page of the menu and its tabs, with the demo data: it opens, nothing goes wrong, nothing sticks out sideways,
// and a screen reader finds one main part with one title.
import fs from "node:fs";
import path from "node:path";
import { everyPage, root } from "./harness.mjs";

const ROUTES = [...fs.readFileSync(path.join(root, "src", "App.tsx"), "utf8").matchAll(/<Route path="(\/[^"*]*)"/g)].map((m) => m[1]);

/** What is wrong with the page as it stands. */
const faults = (page) => page.evaluate(() => {
  const found = [], width = document.documentElement.clientWidth;
  for (const tag of ["main", "h1"]) {
    const n = document.querySelectorAll(tag).length;
    if (n !== 1) found.push(`${n} <${tag}>, expected one`);
  }
  if (document.documentElement.scrollWidth > width) {
    const wide = [...document.querySelectorAll("main *")].filter((e) => e.getBoundingClientRect().right > width + 1).at(-1);
    found.push(`${document.documentElement.scrollWidth - width} px too wide${wide ? `: <${wide.tagName.toLowerCase()}> "${wide.textContent.slice(0, 60)}"` : ""}`);
  }
  for (const alert of document.querySelectorAll("main [role=alert]")) found.push(`it says "${alert.textContent}"`);
  return found;
});

async function healthy(app, theme) {
  const { page, problems } = app, wrong = [], missing = new Set(ROUTES);
  if (await page.locator("html.dark").count() !== (theme === "dark" ? 1 : 0)) wrong.push(`the page isn't ${theme}`);
  await everyPage(app, async (name, route) => {
    missing.delete(route);
    wrong.push(...[...await faults(page), ...problems.splice(0)].map((what) => `${name} (${route}): ${what}`));
  });
  if (missing.size) wrong.push(`not in the menu: ${[...missing].join(", ")}`);
  if (wrong.length) throw new Error(wrong.join("\n"));
}

export default [375, 1280].flatMap((width) => ["light", "dark"].map((theme) => (
  [`every page at ${width} px, ${theme}`, { data: "demo", ai: true, width, theme }, (app) => healthy(app, theme)]
)));
