// Every page of the menu and its tabs, with the demo data: it opens, nothing goes wrong, nothing sticks out sideways,
// and a screen reader finds one main part with one title.
import fs from "node:fs";
import path from "node:path";
import { root } from "./harness.mjs";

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

async function everyPage({ page, menu, settled, problems }, width, theme) {
  const wrong = [], missing = new Set(ROUTES);
  const openMenu = async () => {
    if (width < 768) await page.getByRole("button", { name: "Menu" }).click();
    await menu.waitFor();
  };
  const look = async (name) => {
    await settled();
    const { pathname } = new URL(page.url());
    missing.delete(pathname);
    wrong.push(...[...await faults(page), ...problems.splice(0)].map((what) => `${name} (${pathname}): ${what}`));
    if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape"); // "By hand" opens the form for an account
  };
  if (await page.locator("html.dark").count() !== (theme === "dark" ? 1 : 0)) wrong.push(`the page isn't ${theme}`);
  await openMenu();
  for (let i = 0; i < await menu.getByRole("link").count(); i++) {
    const link = menu.getByRole("link").nth(i), name = (await link.innerText()).split("\n")[0];
    await link.click();
    await look(name);
    const tabs = page.getByRole("main").getByRole("navigation", { name }).getByRole("link");
    for (let j = 1; j < await tabs.count(); j++) {
      await tabs.nth(j).click();
      await look(`${name}, tab ${j + 1}`);
    }
    await openMenu();
  }
  if (missing.size) wrong.push(`not in the menu: ${[...missing].join(", ")}`);
  if (wrong.length) throw new Error(wrong.join("\n"));
}

export default [375, 1280].flatMap((width) => ["light", "dark"].map((theme) => (
  [`every page at ${width} px, ${theme}`, { data: "demo", ai: true, width, theme }, (app) => everyPage(app, width, theme)]
)));
