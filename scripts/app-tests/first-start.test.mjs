// The first start on a new computer: the guide, and what the pages say while there is nothing in them.
import { everyPage, same } from "./harness.mjs";

/** Per page of the menu: what it says without data, and the button or link that leads on. */
const EMPTY = {
  "/": ["Start here", "Import a statement"],
  "/alerts": ["No alerts", "Set up an alert"],
  "/accounts": ["No bank accounts yet", "Add account"],
  "/budget": ["No budget set", "Manage"],
  "/plan": ["No income", "Add"],
  "/subscriptions": ["No subscriptions found yet", "Import a statement"],
  "/goals": ["No goals", "Set your first goal"],
  "/portfolio": ["No assets", "Import positions"],
  "/recurring": ["No recurring investments", "Add the first one"],
  "/markets": ["The list is empty", "Add"],
  "/property": ["No property yet", "Add a property"],
  "/car": ["No car yet", "Add a car"],
  "/reports": ["No reports yet", "Report settings"],
  "/import": ["Add your AI key to use this", "Set up AI"],
  "/connections": ["Connect a bank, about 10 minutes", "Connect"],
};

async function firstStart(app) {
  const { page, settled } = app, main = page.getByRole("main"), guide = main.getByRole("region", { name: "Welcome to KontoMate" });
  await guide.getByRole("button", { name: "Set up my own" }).waitFor();
  await guide.getByRole("button", { name: "Close the welcome guide" }).click();
  await guide.waitFor({ state: "detached" });
  await settled();
  await page.reload();
  await main.getByText("Start here", { exact: true }).waitFor();
  await same("the guide after closing it", () => guide.count(), 0);

  const wrong = [], missing = new Set(Object.keys(EMPTY));
  await everyPage(app, async (name, route) => {
    const [text, next] = EMPTY[route] ?? [];
    if (!text || await page.getByRole("dialog").count()) return; // Settings, Help; the form of "By hand"
    missing.delete(route);
    if (!await main.getByText(text, { exact: true }).count()) wrong.push(`${name} doesn't say "${text}"`);
    if (!await main.locator("a, button").filter({ hasText: next, visible: true }).count()) wrong.push(`${name} has no "${next}"`);
    const said = await main.innerText(), odd = said.match(/.*(?:NaN|undefined|null|Infinity|Invalid Date|\[object).*/g) ?? [];
    wrong.push(...[...odd, ...await main.getByRole("alert").allInnerTexts()].map((line) => `${name} says "${line}"`));
  });
  if (missing.size) wrong.push(`not in the menu: ${[...missing].join(", ")}`);
  if (wrong.length) throw new Error(wrong.join("\n"));
}

export default [["the guide opens and closes, and every empty page says what to do", { data: "new" }, firstStart]];
