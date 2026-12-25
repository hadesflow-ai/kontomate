// The monthly limits are compared with what was spent in the categories that have one, not with all spending.
import { check, finish, openTestDb } from "./lib.mjs";
import { at } from "./clock.mjs";

at("2026-12-20T12:00:00Z");
const db = await openTestDb();
await db.finance("settings.set", { key: "language", value: "en" });
const { items: cats } = await db.finance("categories.list");
const cat = (name) => cats.find((c) => c.name === name).id;
const [groceries, rent, transport, health] = ["Храна и супермаркет", "Жилище и наем", "Транспорт и гориво", "Здраве"].map(cat);
const spend = (amount, category_id, booked_at = "2026-12-10") =>
  db.finance("transactions.add", { booked_at, amount: -amount, description: "Payment", ...(category_id ? { category_id } : {}) });
const budgetAlerts = async () => (await db.one("SELECT api.job_alerts() AS r")).r.filter((a) => a.kind === "budget").map((a) => `${a.title}: ${a.body}`);
const report = async () => {
  const stats = (await db.one("SELECT api.job_monthly_stats('2026-12', 1) AS r")).r;
  return { stats, text: (await db.one("SELECT api.demo_report($1::jsonb) AS r", [JSON.stringify(stats)])).r };
};

await spend(250, groceries);
await spend(900, rent);
await spend(50, transport);
await spend(120, health);
await spend(30, null);
check("without any limit the report doesn't say that budgets were kept", (await report()).text.includes("Every budget was kept"), false);

await db.finance("categories.upsert", { id: groceries, monthly_budget: 400 });
await db.finance("categories.upsert", { id: transport, monthly_budget: 0 }); // 0 is "no limit", as the page shows it
await db.finance("categories.upsert", { id: health, monthly_budget: 100 });
await db.finance("alerts.upsert", { kind: "budget_exceeded", category_id: health, threshold: 100 });
await db.finance("categories.archive", { id: health });

const want = { budget_eur: 400, limited_spent_eur: 250, unlimited_spent_eur: 1100 };
const limits = (t) => ({ budget_eur: t.budget_eur, limited_spent_eur: t.limited_spent_eur, unlimited_spent_eur: t.unlimited_spent_eur });
const budget = await db.finance("budget.month", { month: "2026-12" });
check("budget page: 250 of 400, the rest apart", limits(budget.totals), want);
check("both parts are all the spending", budget.totals.limited_spent_eur + budget.totals.unlimited_spent_eur, budget.totals.expenses_eur);
check("dashboard: the same", limits((await db.finance("dashboard.overview")).month), want);
check("an archived category has no limit", budget.categories.find((c) => c.id === health).budget_eur, null);
check("no alert while the limits hold, also not for an archived category", await budgetAlerts(), []);
const first = await report();
check("monthly report: the same", limits(first.stats.budget), want);
check("monthly report: the budgets were kept", first.text.includes("Every budget was kept"), true);
check("monthly report: the owner's own figures are not called a sample", [first.text.includes("Sample report"), first.text.endsWith("*This is information, not investment advice.*")], [false, true]);

await spend(200, groceries);
check("alert: over the limit, with the money that counts against it", await budgetAlerts(),
  ["The monthly budget is used up: Spent €450.00 of €400.00 (113%) this month in the categories with a limit."]);
check("monthly report: the exceeded limit is marked", (await report()).text.includes("€400.00 (over)"), true);

finish("budget");
