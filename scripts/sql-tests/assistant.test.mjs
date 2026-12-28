// What the assistant proposes: the card under the chat shows the amount in the currency it will be saved in.
import { check, finish, openTestDb } from "./lib.mjs";

const db = await openTestDb();
const { finance } = db;
await finance("categories.list"); // the first call creates the default categories, accounts and alerts
const propose = async (method, params) => {
  const { action_id } = await finance("assistant.propose", { method, params });
  return (await finance("assistant.actions")).items.find((a) => Number(a.id) === Number(action_id));
};

check("a payment without an account is in the currency of the cash", (await propose("transactions.add", { amount: -5, description: "Coffee" })).currency, "EUR");
check("a payment in another currency says so", (await propose("transactions.add", { amount: -5, description: "Tea", currency: "gbp" })).currency, "GBP");
check("other proposals have none", (await propose("facts.add", { fact: "Likes tea" })).currency, null);

const { item: plan } = await finance("recurring.upsert", { name: "World fund", amount: 100, currency: "USD", day_of_month: 5, platform: "Broker" });
check("a recurring investment keeps its own currency", (await propose("recurring.mark_done", { id: plan.id })).currency, "USD");

finish("assistant");
