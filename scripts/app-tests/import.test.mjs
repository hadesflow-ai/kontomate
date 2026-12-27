// Bank statements: read by the (fake) AI, corrected in the review, saved, imported again and undone; and one in leva.
import { same, until } from "./harness.mjs";

/** A CSV as a bank gives it, and what an AI reads in it. The IBAN is the example of the Bulgarian National Bank. */
function statement(rows, { from, to, closing, currency = "EUR" }) {
  const iban = "BG80BNBG96611020345678";
  return {
    csv: [`Account;${iban};${currency}`, "Date;Description;Amount", ...rows.map((r) => r.join(";")), `Closing balance;${closing}`].join("\n"),
    answer: {
      platform: null, currency, notes: null, iban, period_from: from, period_to: to, closing_balance: closing, closing_date: to,
      rows: rows.map(([date, description, amount]) => ({ date, description, amount, counterparty: null, currency })),
    },
  };
}

const MARCH = { from: "2026-03-01", to: "2026-03-31" };
const ROWS = [["2026-03-02", "Supermarket Lozen", -54.2], ["2026-03-05", "Salary for February", 2100], ["2026-03-09", "Card 0417", -18.99], ["2026-03-20", "Pharmacy", -7.35]];

/** The Import page as the user works with it. */
function importPage({ page, menu, settled, ai }) {
  const main = page.getByRole("main");
  const tile = (account) => main.getByRole("listitem").filter({ has: page.getByRole("button", { name: `More actions for ${account}` }) });
  return {
    main, tile,
    open: async () => { await menu.getByRole("link", { name: "Add data" }).click(); await settled(); },
    async choose(name, csv) {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), main.getByRole("button", { name: /^File / }).click()]);
      await chooser.setFiles({ name, mimeType: "text/csv", buffer: Buffer.from(csv) });
    },
    newAccount: async (bank, name) => {
      await main.getByLabel("Account", { exact: true }).selectOption({ label: "+ New account…" });
      await main.getByLabel("Bank", { exact: true }).fill(bank);
      await main.getByLabel("Account name").fill(name);
    },
    read: (answer) => { ai.says.import = answer; return main.getByRole("button", { name: "Read the file" }).click(); },
    review: (rows) => main.getByRole("heading", { name: `2. Review (${rows} rows)` }).waitFor(),
    async save(rows) {
      await main.getByRole("button", { name: `Save ${rows}` }).click();
      await main.getByRole("status").getByText("imported").waitFor();
      await settled();
    },
    balance: (when, account, amount) => same(`the balance of ${account} ${when}`, async () => (await tile(account).innerText()).match(/−?€[\d.,]+/)?.[0], amount),
  };
}

/** What every account has, oldest first: "Supermarket Lozen -54.2". */
const saved = async (finance, account) => (await finance("transactions.list", { from: "2000-01-01" })).items
  .filter((t) => t.account_name === account).map((t) => `${t.description} ${t.amount}`).reverse();

async function aStatement(app) {
  const { page, menu, ai, finance, settled } = app, form = importPage(app), { main } = form;
  await menu.getByRole("link", { name: "Settings" }).click();
  await main.getByLabel("Service").selectOption({ label: "Other, OpenAI-compatible (e.g. Ollama, LM Studio)" });
  await main.getByLabel("Server address").fill(ai.url);
  const settings = main.locator("#ai");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await settings.getByRole("button", { name: "Test" }).click();
  await page.getByText("The AI answered. You’re all set.").first().waitFor();

  await form.open();
  await form.newAccount("Postbank", "Everyday");
  const first = statement(ROWS, { ...MARCH, closing: 3019.46 });
  await form.choose("march.csv", first.csv);
  await form.read(first.answer);
  await form.review(4);
  const wrong = main.getByRole("row", { name: "Card 0417" });
  await wrong.getByRole("textbox", { name: "Amount" }).fill("-19.99");
  await wrong.getByRole("textbox", { name: "Description" }).fill("Bookshop");
  await form.save("4 rows");
  const corrected = ["Supermarket Lozen -54.2", "Salary for February 2100", "Bookshop -19.99", "Pharmacy -7.35"];
  await same("the account after the first file", () => saved(finance, "Everyday"), corrected);
  await form.balance("at the end of the statement", "Postbank · Everyday", "€3,019.46");
  await main.getByRole("link", { name: "See the transactions" }).click();
  await main.getByRole("row", { name: "Bookshop" }).getByRole("cell", { name: "−€19.99" }).waitFor();
  await same("the account's card", async () => (await main.getByRole("listitem").filter({ hasText: "Everyday" }).first().innerText()).match(/€[\d.,]+/)?.[0], "€3,019.46");

  await form.open();
  await form.choose("march (1).csv", first.csv);
  await main.getByRole("alert").getByText("Already imported").waitFor();
  await same("reading the same file again", () => main.getByRole("button", { name: "Read the file" }).isDisabled(), true);

  // The whole month, downloaded later: the rows that are there already aren't added again.
  const more = statement([ROWS[0], ROWS[1], ["2026-03-09", "Bookshop", -19.99], ROWS[3], ["2026-03-28", "Cinema", -12]], { ...MARCH, closing: 3007.46 });
  await form.choose("march complete.csv", more.csv);
  await form.read(more.answer);
  await form.review(5);
  await form.save("1 row");
  await same("the account after the second file", () => saved(finance, "Everyday"), [...corrected, "Cinema -12"]);
  await form.balance("at the end of the longer statement", "Postbank · Everyday", "€3,007.46");

  const { id } = (await finance("accounts.list")).items.find((a) => a.name === "Everyday");
  await finance("transactions.add", { account_id: id, amount: -10, booked_at: "2026-03-30", description: "Typed by hand" });
  const undo = async (file, count) => {
    await main.getByRole("listitem").filter({ hasText: file }).getByRole("button", { name: "Undo import" }).click();
    const dialog = page.getByRole("dialog", { name: `Undo the import of ${file}?` });
    await dialog.getByText(`Transactions this file added: ${count}.`).waitFor();
    await dialog.getByRole("button", { name: "Undo import" }).click();
    await dialog.waitFor({ state: "hidden" });
    await settled();
  };
  await undo("march complete.csv", 1);
  await same("the account without the second file", () => saved(finance, "Everyday"), [...corrected, "Typed by hand -10"]);
  await undo("march.csv", 4);
  await same("the account without both files", () => saved(finance, "Everyday"), ["Typed by hand -10"]);
}

/** Two accounts; the AI takes its time with the first one's statement, and meanwhile "Import statement" of the other is clicked. */
async function anotherAccountMeanwhile(app) {
  const { menu, finance } = app, form = importPage(app), { main } = form;
  for (const name of ["Everyday", "Savings"]) await finance("accounts.add", { name, bank: "Postbank", kind: "bank", balance: 100, currency: "EUR" });
  await form.open();
  await form.tile("Postbank · Everyday").getByRole("button", { name: "Import statement" }).click();
  const { csv, answer } = statement(ROWS, { ...MARCH, closing: 3019.46 });
  await form.choose("march.csv", csv);
  let ready;
  await form.read(() => new Promise((r) => { ready = () => r(answer); }));
  const reading = main.getByRole("button", { name: "Reading the file" });
  await reading.waitFor();
  await form.tile("Postbank · Savings").getByRole("button", { name: "Import statement" }).click({ force: true }); // it is disabled
  await menu.getByRole("link", { name: "Budget" }).click(); // reading goes on while another page is open
  await main.getByRole("heading", { name: "Budget", level: 1 }).waitFor();
  await menu.getByRole("link", { name: "Add data" }).click();
  await reading.waitFor();
  await until("the file to reach the AI", () => ready);
  ready();
  await form.review(4);
  await main.getByText("The rows go into “Postbank · Everyday”.").waitFor();
  await form.save("4 rows");
  await same("Everyday", async () => (await saved(finance, "Everyday")).length, 4);
  await same("Savings", async () => (await saved(finance, "Savings")).length, 0);
}

/** Bulgaria has the euro since 2026: what comes in leva from before is stored in euros, 1 for 1.95583 leva. */
async function leva(app) {
  const { page, menu, finance, settled } = app, form = importPage(app), { main } = form;
  const { csv, answer } = statement([["2025-11-03", "Заплата", 1955.83], ["2025-11-07", "Билла", -19.56], ["2025-11-19", "Топлофикация", -97.79]],
    { from: "2025-11-01", to: "2025-11-30", closing: 3911.66, currency: "BGN" });
  await form.open();
  await form.newAccount("DSK Bank", "Old account");
  await form.choose("november.csv", csv);
  await form.read(answer);
  await form.review(3);
  await form.save("3 rows");
  await same("the payments", () => saved(finance, "Old account"), ["Заплата 1000", "Билла -10", "Топлофикация -50"]);
  await form.balance("at the end of the statement", "DSK Bank · Old account", "€2,000.00");
  await same("the account's currency", async () => (await finance("accounts.list")).items.find((a) => a.name === "Old account").currency, "EUR");
  await main.getByRole("link", { name: "See the transactions" }).click();
  await main.getByRole("row", { name: "Билла" }).getByRole("cell", { name: "−€10.00" }).waitFor();
  for (const name of ["Accounts & transactions", "Add data"]) {
    await menu.getByRole("link", { name }).click();
    await settled();
    await same(`leva on the page "${name}"`, async () => (await page.locator("body").innerText()).match(/.*(?:BGN|лв).*/g), null);
  }
}

export default [
  ["a statement is corrected, saved, not added twice, and undone", {}, aStatement],
  ["a click on another account while a file is read doesn't redirect it", { ai: true }, anotherAccountMeanwhile],
  ["a statement in leva becomes an account in euros", { ai: true }, leva],
];
