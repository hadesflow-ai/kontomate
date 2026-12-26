// Yellow is for the main action, so a view has at most one yellow button: also an empty page, and one with several things to do.
import type { QueryClient } from "@tanstack/react-query";
import type { Connection, PlanSummary, RecurringInvestment } from "@/lib/finance-types";
import { activate, check, done } from "@/lib/test/setup";
import Assistant from "@/pages/Assistant";
import Connections from "@/pages/Connections";
import Goals from "@/pages/Goals";
import Markets from "@/pages/Markets";
import Plan from "@/pages/Plan";
import Recurring from "@/pages/Recurring";
import Settings from "@/pages/Settings";
import { pageHtml, yellow } from "./pages";

await activate("en");
const one = (name: string, html: string, text: string) => { const found = yellow(html); check(`${name}: one yellow button`, found.length === 1 && found[0].includes(text), found); };

const recurring = (items: Partial<RecurringInvestment>[]) => pageHtml(<Recurring />, [["recurring.list", { period: "2026-12", items }]]);
const investment = { id: 1, name: "World ETF", platform: "Broker", amount: 200, currency: "EUR", estimated_amount: 200, day_of_month: 1, is_active: true, due_date: "2026-12-01", history: [], total_invested: 0 };
one("no recurring investments", recurring([]), "Add the first one");
one("recurring investments", recurring([investment, { ...investment, id: 2 }]), "New");
one("no goals", pageHtml(<Goals />, [["goals.list", { monthly_growth_eur: null, items: [] }]]), "Set your first goal");
one("an empty watchlist", pageHtml(<Markets />, [["markets.watchlist", { items: [] }]]), "Add");
const plan = { income: [], expenses: [], totals: {} } as unknown as PlanSummary;
one("an empty plan", pageHtml(<Plan />, [["plan.summary", plan]]), "Add");

const bank = (id: number): Connection => ({ id, provider: "enable_banking", external_id: `s${id}`, name: `Bank ${id}`, status: "expired", institution: `Bank ${id}`, country: "DE", accounts: [] }) as unknown as Connection;
const enable_banking = { app_id: "00000000-0000-0000-0000-000000000000", hint: "0000", updated_at: "2026-12-01T10:00:00Z" };
one("two banks to reconnect", pageHtml(<Connections />, [["connections.list", { items: [bank(1), bank(2)] }]], "/connections", (client: QueryClient) => {
  client.setQueryData(["connections-status"], { secure_storage: true, platforms: [], enable_banking, redirect_url: "", bank_pending: false, last_bank: null });
}), "Reconnect");

const settings = (update: Record<string, unknown>) => pageHtml(<Settings />, [["settings.get", { settings: {} }]], "/settings", (client: QueryClient) => {
  client.setQueryData(["ai-status"], { configured: false, provider: "openrouter", base_url: "", model: "m", key_hint: null, secure_storage: true });
  client.setQueryData(["update-status"], { version: "0.2.0", enabled: true, mode: "install", ...update });
});
one("Settings with an update to install", settings({ state: "ready", available: "0.3.0" }), "Restart");
check("Settings with nothing to do: none", yellow(settings({ state: "latest" })).length === 0, yellow(settings({ state: "latest" })));

const change = (id: number) => ({ id, method: "transactions.add", params: { amount: -5, description: "Lunch" }, recurring_name: null, asset_symbol: null, category_name: null, currency: null });
const chat = pageHtml(<Assistant />, [["chat.history", { items: [] }, { limit: 100 }], ["assistant.actions", { items: [change(1), change(2)] }]], "/assistant", (client: QueryClient) => {
  client.setQueryData(["ai-status"], { configured: true, provider: "openrouter", base_url: "", model: "m", key_hint: null, secure_storage: true });
});
check("the assistant with changes to confirm: one yellow button, for sending", yellow(chat).length === 1 && chat.split("Confirm</button>").length === 3, yellow(chat));
done();
