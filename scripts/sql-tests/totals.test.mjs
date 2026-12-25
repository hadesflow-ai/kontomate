// The same month must give the same income and spending wherever it is shown.
import { check, day, finish, openTestDb } from "./lib.mjs";

const db = await openTestDb();
const today = await day(db);
const { items: cats } = await db.finance("categories.list"); // the first call also creates the default categories
const byKind = (kind, n = 0) => cats.filter((c) => c.kind === kind)[n].id;
const [salary, groceries, shopping] = [byKind("income"), byKind("expense"), byKind("expense", 1)];

const add = (amount, description, category_id) => db.finance("transactions.add", { booked_at: today, amount, description, category_id });
await add(2000, "Salary", salary);
await add(-600, "Groceries", groceries);
await add(-400, "Jacket", shopping);
await add(400, "Jacket returned", shopping);

const month = (await db.finance("dashboard.overview")).month;
check("a refund lowers spending and is not income: dashboard", [month.income_eur, month.expenses_eur], [2000, 600]);

const flow = await db.finance("dashboard.cashflow", { days: 30 });
check("the cash-flow chart says the same", [flow.income_eur, flow.expenses_eur], [2000, 600]);

finish("totals");
