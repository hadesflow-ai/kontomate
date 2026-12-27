// Cash and a payment typed in by hand: the balance follows every step.
import { same } from "./harness.mjs";

async function cash({ page, menu, settled }) {
  const main = page.getByRole("main"), dialog = page.getByRole("dialog");
  const card = main.getByRole("listitem").filter({ has: page.getByRole("button", { name: "More actions for Cash" }) });
  const shows = (when, amount) => same(`the cash ${when}`, async () => (await card.innerText()).match(/−?€[\d.,]+/)?.[0], amount);
  /** Fills in the open form and closes it with this button. */
  const save = async (button) => {
    await dialog.getByRole("button", { name: button }).click();
    await dialog.waitFor({ state: "hidden" });
  };

  await menu.getByRole("link", { name: "Accounts & transactions" }).click();
  await page.getByRole("button", { name: "Add account" }).click();
  await dialog.getByText("Cash", { exact: true }).click();
  await dialog.getByLabel("Cash you have now").fill("250.50");
  await save("Save");
  await shows("as typed in", "€250.50");

  await page.getByRole("button", { name: "Add transaction" }).click();
  await dialog.getByLabel("Amount").fill("40.25");
  await dialog.getByLabel("Description").fill("Shoe repair");
  await save("Add transaction");
  await shows("after a payment of 40.25", "€210.25");
  const row = main.getByRole("row", { name: "Shoe repair" });
  await same("the payment in the list", () => row.getByRole("cell").last().innerText(), "−€40.25");

  const edit = async (change) => { await row.getByRole("button", { name: "Shoe repair" }).click(); await change(); await save("Save"); };
  await edit(() => dialog.getByLabel("Amount").fill("45.5"));
  await shows("after correcting it to 45.50", "€205.00");
  await edit(() => dialog.getByText("Money in", { exact: true }).click());
  await shows("when it was money in", "€296.00");
  await edit(() => dialog.getByText("Money out", { exact: true }).click());
  await shows("when it was money out after all", "€205.00");

  await row.getByRole("button", { name: "Shoe repair" }).click();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog", { name: "Delete this transaction?" }).getByRole("button", { name: "Delete" }).click();
  await shows("without the payment", "€250.50");
  await row.waitFor({ state: "detached" });

  await menu.getByRole("link", { name: "Dashboard" }).click();
  await page.getByRole("region", { name: "Net worth" }).getByText("€250.50").first().waitFor();
  await settled();
}

export default [["the balance follows a payment that is added, corrected and deleted", {}, cash]];
