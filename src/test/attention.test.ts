// "Needs attention" on the dashboard: every item the server can send gets a sentence and a link, in every language.
import fs from "node:fs";
import { check, done } from "../../server/test/harness";
import { attentionLine } from "../lib/attention";
import type { AttentionItem } from "../lib/finance-types";
import { LANGUAGES, activate } from "../i18n";
import { navPageAt } from "../lib/nav";

(globalThis as { document?: unknown }).document = { documentElement: {} };

const item = (code: string, link: string, params: Record<string, unknown>) => ({ code, link, params }) as unknown as AttentionItem;
const ITEMS: AttentionItem[] = [1, 3].flatMap((count) => [
  item("connection_broken", "/connections", { count, name: "Test Bank", expired: true }),
  item("connection_broken", "/connections", { count, name: "Test Bank", expired: false }),
  item("consent_ending", "/connections", { count, name: "Test Bank", date: "2027-01-03", days: 8 }),
  item("direction_unknown", "/accounts", { count }),
  item("same_account", "/accounts", { count, name: "Test Bank" }),
  item("transfers_suggested", "/accounts", { count }),
  item("budget_over", "/budget", { count, name: "Test Bank", spent_eur: 512.3, budget_eur: 400, over_eur: 112.3 }),
  item("uncategorized", "/budget", { count, month: "2026-11" }),
]);

// ---- The codes the database sends (unvalued is told beside the amounts themselves, not here)
const sql = fs.readFileSync("db/kontomate-api.sql", "utf8");
const body = sql.slice(sql.indexOf("FUNCTION api.f_dashboard__attention")).split("\n$$;")[0].split("END $$;")[0];
const codes = [...new Set([...body.matchAll(/'code', '(\w+)'/g)].map((m) => m[1]))].sort();
const known = [...new Set(ITEMS.map((i) => i.code as string)), "unvalued"].sort();
check("every code of dashboard.attention is covered", codes.length === 8 && codes.join() === known.join(), codes);

for (const { code: lang } of LANGUAGES) {
  await activate(lang);
  const lines = ITEMS.map((i) => ({ i, line: attentionLine(i)! }));
  const bad = lines.filter(({ line }) => !line || /[{}]|attention\.|\b(?:undefined|null)\b/.test(line.text + line.action) || !line.text || !line.action);
  check(`${lang}: a full sentence and a link for each`, bad.length === 0, bad);
  const nameless = lines.filter(({ i, line }) => "name" in i.params && !line.text.includes("Test Bank"));
  check(`${lang}: the first bank or category is named`, nameless.length === 0, nameless.map((x) => x.line.text));
  const uncounted = lines.filter(({ i, line }) => i.params.count === 3 && !/[23]/.test(line.text));
  check(`${lang}: several are counted`, uncounted.length === 0, uncounted.map((x) => x.line.text));
}

await activate("en");
const by = (code: string, count: number) => attentionLine(ITEMS.find((i) => i.code === code && i.params.count === count)!)!;
check("a broken connection leads to Connections", by("connection_broken", 1).to === "/connections" && by("connection_broken", 1).tone === "error", by("connection_broken", 1));
const [page, query] = by("uncategorized", 1).to.split("?"), list = new URLSearchParams(query), today = new Date();
const lastMonth = new Date(Date.UTC(today.getFullYear(), today.getMonth() - 1, 1)).toISOString().slice(0, 10);
check("“without a category” opens the list of these payments, since the first of last month", page === "/accounts" && list.get("category") === "none" && list.get("from") === lastMonth, by("uncategorized", 1).to);
check("“in or out?” opens the payments without a direction", by("direction_unknown", 3).to === "/accounts?direction=unknown", by("direction_unknown", 3).to);
check("every link leads to a page", ITEMS.every((i) => navPageAt(attentionLine(i)!.to.split("?")[0])), null);
check("not valued: told beside the amounts, not here", attentionLine(item("unvalued", "/accounts", { kind: "account", name: "X", currency: "ARS", count: 1, reason: "no_rate" })) === null, null);
check("a code this version doesn't know is left out", attentionLine(item("something_new", "/", {})) === null, null);

done();
