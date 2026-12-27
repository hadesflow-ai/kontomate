// "Hide amounts": no page says how much the user has, earns or spends. Market prices are public and stay.
import { everyPage } from "./harness.mjs";

/** Everything the page says that looks like money or a quantity: beside a currency, or with decimals. Percentages don't count. */
const amounts = (page) => page.evaluate(() => {
  const texts = [document.title, ...document.body.innerText.split(/[\n\t]/)];
  for (const e of document.querySelectorAll("*")) {
    for (const name of ["aria-label", "aria-valuetext", "title", "placeholder", "alt"]) if (e.hasAttribute(name)) texts.push(e.getAttribute(name));
    if (e.matches("input, textarea")) texts.push(e.value);
  }
  return texts.flatMap((text) => [...text.matchAll(/[€$£]\s?\d[\d.,]*|\d[\d.,]*\s?(?:€|EUR|USD)|(?<![\d.]|\w-)\d[\d,]*\.\d+(?![\d.%])/g)].map(([amount]) => ({ amount, text })));
});

async function hidden(app) {
  const { page, settled, finance } = app, click = (name) => page.getByRole("complementary").getByRole("button", { name }).click();
  const lists = await Promise.all(["portfolio.holdings", "markets.watchlist"].map((method) => finance(method)));
  const prices = new Set(lists.flatMap((list) => list.items).map((asset) => Number(asset.price).toFixed(2)));
  const seen = new Set(), withAmounts = [];
  const look = async (name) => {
    for (const { amount, text } of await amounts(page)) if (!prices.has(amount.replace(/[^\d.]/g, ""))) seen.add(`${name}: "${text.slice(0, 100)}"`);
  };
  await click("Hide amounts");
  await everyPage(app, async (name, route) => {
    if (route === "/releases") return; // its text explains how amounts are written
    await look(name);
    for (const chart of await page.getByRole("main").locator("svg.recharts-surface").all()) {
      await chart.hover({ force: true }); // what a chart says about the point under the mouse
      await settled();
      await look(`${name}, a chart`);
    }
    if (await page.getByRole("dialog").count()) return;
    await click("Show amounts");
    await settled();
    if ((await amounts(page)).length > prices.size) withAmounts.push(name);
    await click("Hide amounts");
    await settled();
    await look(`${name}, hidden again`);
  });
  if (seen.size) throw new Error(`shown although amounts are hidden:\n${[...seen].join("\n")}`);
  if (withAmounts.length < 10) throw new Error(`only these pages showed amounts at all: ${withAmounts.join(", ")}`);
}

export default [["no page shows a personal amount", { data: "demo", ai: true }, hidden]];
