// The assistant without an AI key, and the card with the changes it proposes. Also: which answers follow the prices.
import type { QueryClient } from "@tanstack/react-query";
import { activate, check, done } from "@/lib/test/setup";
import { refreshEvery } from "@/lib/api";
import Assistant from "@/pages/Assistant";
import { pageHtml, textOf } from "./pages";

await activate("en");
const page = (configured: boolean, actions: unknown[] = []) => pageHtml(<Assistant />, [["chat.history", { items: [] }, { limit: 100 }], ["assistant.actions", { items: actions }]], "/assistant",
  (client: QueryClient) => { client.setQueryData(["ai-status"], { configured, provider: "openrouter", base_url: "", model: "m", key_hint: null, secure_storage: true }); });

const ready = page(true);
check("with AI: what to ask, and a box to ask it in", textOf(ready).includes("What did I spend the most on this month?") && ready.includes("<textarea"), textOf(ready));
const none = page(false);
check("without AI: only how to set it up", textOf(none).includes("Add your AI key to use this") && !textOf(none).includes("What did I spend the most") && !none.includes("<textarea"), textOf(none));
check("the page has its main region", (ready.match(/<main/g) ?? []).length === 1, null);

const action = (over: Record<string, unknown>) => ({ id: 1, method: "transactions.add", params: {}, recurring_name: null, asset_symbol: null, category_name: null, currency: null, ...over });
const card = (over: Record<string, unknown>) => { const text = textOf(page(true, [action(over)])); return text.slice(text.indexOf("Waiting for your OK")); };
const cost = card({ params: { amount: -25, description: "Lunch" }, category_name: "Храна", currency: "USD" });
check("a transaction in dollars is shown in dollars", cost.includes("−$25.00") && !cost.includes("€"), cost);
check("…with its category, without dots between", cost.includes("Lunch (") && !cost.includes("·"), cost);
const paid = card({ method: "recurring.mark_done", params: { id: 3, amount: 150 }, recurring_name: "World ETF", currency: "GBP" });
check("a paid investment has its own currency", paid.includes("£150.00") && !paid.includes("€"), paid);
const alert = card({ method: "alerts.upsert", params: { kind: "price_above", asset_id: 4, threshold: 260.5 }, asset_symbol: "ACME", currency: "USD" });
check("a price alert too", alert.includes("ACME above $260.50"), alert);
check("without one it is euros", card({ params: { amount: 12, description: "Gift" } }).includes("+€12.00"), card({ params: { amount: 12, description: "Gift" } }));

// ---- open pages follow the prices
check("pages with prices ask again every few minutes", ["dashboard.overview", "portfolio.holdings", "accounts.list", "goals.list", "recurring.list", "plan.summary", "markets.watchlist"].every((m) => refreshEvery(m) === 300_000), null);
check("…others only when needed", refreshEvery("transactions.list") === false && refreshEvery("settings.get") === false, null);

done();
