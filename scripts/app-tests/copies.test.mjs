// The user's own copies: the export, and a backup made by hand.
import fs from "node:fs";
import path from "node:path";
import { same, until } from "./harness.mjs";

async function copies({ page, menu, finance, api, dir }) {
  const main = page.getByRole("main");
  await menu.getByRole("link", { name: "Settings" }).click();

  const [download] = await Promise.all([page.waitForEvent("download"), main.getByRole("button", { name: "Download the data" }).click()]);
  await same("the name of the file", () => download.suggestedFilename().replace(/\d/g, "0"), "kontomate-export-0000-00-00.json");
  const file = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
  const rows = (list) => list.map((t) => `${t.booked_at} ${t.description} ${t.amount}`).sort();
  const { items } = await finance("transactions.list", { from: "2000-01-01", limit: 500 });
  await same("the exported transactions", () => rows(file.transactions), rows(items));

  // The day's own backup is made ten seconds after the start; this one comes on top.
  const panel = main.locator("#backups"), backups = async () => (await api("backup", { action: "status" })).backups.map((b) => b.name);
  await until("the day's first backup", async () => (await backups()).length === 1, 30_000);
  const [first] = await backups();
  await panel.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Backup saved", { exact: true }).first().waitFor();
  await same("the page", async () => (await panel.innerText()).match(/\d+ backups? kept/)?.[0], "2 backups kept");
  const [added] = (await backups()).filter((name) => name !== first);
  await until("the new one to have data in it", () => fs.statSync(path.join(dir, "backups", added)).size > 1_000_000);
}

export default [["the export has every transaction, and \"Back up now\" adds a backup", { data: "demo" }, copies]];
