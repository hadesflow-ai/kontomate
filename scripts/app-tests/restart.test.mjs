// What was chosen and typed in is still there after the app was closed and opened again.
import { same } from "./harness.mjs";

async function restart({ page, menu, settled, restart, finance }) {
  const main = page.getByRole("main"), sidebar = page.getByRole("complementary");
  await menu.getByRole("link", { name: "Settings" }).click();
  await main.getByRole("group", { name: "Theme" }).getByText("Dark", { exact: true }).click();
  await main.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "Deutsch" }).click();
  await main.getByRole("heading", { name: "Einstellungen", level: 1 }).waitFor();
  await sidebar.getByRole("button", { name: "Beträge ausblenden" }).click();
  await settled();
  const { id } = (await finance("accounts.list")).items.find((a) => a.kind === "bank");
  await finance("transactions.add", { account_id: id, amount: -12.34, booked_at: "2026-01-15", description: "Typed in last" });

  await restart();
  await main.getByRole("heading", { name: "Übersicht", level: 1 }).waitFor();
  await settled();
  await same("the theme", () => page.locator("html").getAttribute("class"), "dark");
  await same("the language", async () => [await page.locator("html").getAttribute("lang"), (await finance("settings.get")).settings.language], ["de", "de"]);
  await sidebar.getByRole("button", { name: "Beträge anzeigen" }).waitFor();
  await main.getByText("****", { exact: true }).first().waitFor();
  await same("amounts on the dashboard", async () => (await main.innerText()).match(/\d\s?€|€\s?\d/g), null);
  await same("the last payment", async () => (await finance("transactions.list", { from: "2026-01-15", to: "2026-01-15" })).items.map((t) => `${t.description} ${t.amount}`), ["Typed in last -12.34"]);
}

export default [["hidden amounts, the theme, the language and the data survive a restart", { data: "demo" }, restart]];
