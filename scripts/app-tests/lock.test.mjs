// The app lock: without the password there is nothing to see, neither on the page nor from the server.
import { same } from "./harness.mjs";

const PASSWORD = "blue-kettle-42"; // of a throwaway folder

async function lock({ page, menu, settled, restart, finance, problems }) {
  const main = page.getByRole("main"), panel = main.locator("#lock"), screen = page.getByRole("alertdialog", { name: "KontoMate is locked" });
  const unlock = async (password) => {
    await screen.getByLabel("Password").fill(password);
    await screen.getByRole("button", { name: "Unlock" }).click();
  };
  await menu.getByRole("link", { name: "Settings" }).click();
  await panel.getByRole("button", { name: "Turn on" }).click();
  await panel.getByLabel("New password").fill(PASSWORD);
  await panel.getByLabel("Repeat the password").fill(PASSWORD);
  await panel.getByRole("button", { name: "Turn on" }).click();
  await panel.getByRole("combobox", { name: "Lock when idle" }).selectOption("Never");
  await panel.getByRole("button", { name: "Lock now" }).click();
  await screen.waitFor();

  await unlock("not-the-password");
  await screen.getByText("Wrong password.").waitFor();
  await same("answers with an error", () => problems.filter((p) => !p.startsWith("console")).map((p) => p.split(" for ")[0].replace(/http.*\/api/, "/api")), ["400 from /api/lock"]);
  problems.splice(0);

  for (const again of [() => page.goto(new URL("/", page.url()).href), restart]) {
    await again();
    await screen.waitFor();
    await settled();
    await same("the locked page", async () => /€|Menu|Net worth/i.test(await page.locator("body").innerText()), false);
    await same("the locked server", () => finance("accounts.list").catch((e) => e.message.split(": ").at(-1)), "app_locked");
  }

  await unlock(PASSWORD);
  await main.getByRole("heading", { name: "Dashboard", level: 1 }).waitFor();
  await page.getByRole("region", { name: "Net worth" }).getByText(/€\d/).first().waitFor();
  await settled();
}

export default [["a wrong password shows nothing, the right one opens the app", { data: "demo" }, lock]];
