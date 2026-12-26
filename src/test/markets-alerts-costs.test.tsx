// Markets, Alerts, and the costs of a car: names, what is clickable, and what a new price alert starts with.
import { activate, check, done } from "@/lib/test/setup";
import type { WatchItem } from "@/lib/finance-types";
import { suggestedThreshold, thresholdFor } from "@/lib/price-alert";
import Alerts from "@/pages/Alerts";
import Car from "@/pages/Car";
import Markets from "@/pages/Markets";
import Portfolio from "@/pages/Portfolio";
import { pageHtml, pageText, textOf } from "./pages";
import { run, serve, words } from "./run";

await activate("en");
const tick = () => new Promise((r) => setTimeout(r, 20));

// ---- Markets
const coin = { asset_id: 1, symbol: "BTC", name: "Bitcoin", asset_class: "crypto", unit: "unit", price: 60000, currency: "EUR", change_24h_pct: 1.2, updated_at: null, alerts: 0, held: true,
  price_source: "coingecko", history: [{ date: "2026-12-24", close: 59000 }, { date: "2026-12-25", close: 60000 }] } as unknown as WatchItem;
const gold = { ...coin, asset_id: 2, symbol: "XAU", name: "Злато (грам)", asset_class: "gold", unit: "g", price: 110, history: [{ date: "2026-12-25", close: 110 }] } as unknown as WatchItem;
const html = pageHtml(<Markets />, [["markets.watchlist", { items: [coin, gold] }]]);
const markets = textOf(html);
check("gold is called gold, its market code is in the small text", markets.includes("| Gold | XAU, in your portfolio |") && markets.includes("| BTC | Bitcoin, Crypto, in your portfolio |"), markets.slice(0, 500));
check("a price without a history shows no line and no remark", !markets.includes("no history") && html.split('class="h-10 w-28"').length === 2, markets.slice(0, 500));
check("the button to remove it says its name", html.includes('aria-label="Remove Gold from the list"'), "");

// ---- a new price alert
check("an alert starts 10% away from today's price, or at a move of 5%", suggestedThreshold("price_above", 200) === "220" && suggestedThreshold("price_below", 200) === "180"
  && suggestedThreshold("price_change_pct", 200) === "5" && suggestedThreshold("price_above", null) === "", suggestedThreshold("price_below", 200));
check("a price is not taken for a percent, nor the other way round", thresholdFor("price_change_pct", { kind: "price_above", value: "250" }, 200) === "5"
  && thresholdFor("price_below", { kind: "price_change_pct", value: "7" }, 200) === "180", "");
check("a price typed by the user stays, a suggested one follows the kind", thresholdFor("price_below", { kind: "price_above", value: "250" }, 200) === "250"
  && thresholdFor("price_below", { kind: "price_above", value: "220" }, 200) === "180", "");

// ---- Alerts
const note = (id: number, link: string | null, read_at: string | null) => ({ id, title: `Alert ${id}`, body: "Text", link, read_at, created_at: "2026-12-25T10:00:00Z" });
const feed = pageHtml(<Alerts />, [["notifications.list", { items: [note(1, "/goals", null), note(2, null, null)], unread: 2 }, { limit: 100 }], ["alerts.list", { items: [] }]]);
const rows = feed.split("<li").slice(1);
check("an unread alert is marked in ink and says so", rows[0].includes('bg-foreground"><span class="sr-only">Unread</span>') && !feed.includes("bg-primary\"></span>"), rows[0].slice(0, 400));
check("only an alert that opens a page has a chevron", rows.length === 2 && rows[0].includes("chevron-right") && !rows[1].includes("chevron-right"), rows.map((r) => r.slice(0, 120)));

// ---- a balance rule: in the account's currency
const balanceRule = { id: 1, kind: "low_balance", threshold: 100, is_active: true, last_triggered_at: null, note: null, account_id: 7, account_name: "Dollars", account_currency: "USD" };
serve({ "notifications.list": { items: [], unread: 0 }, "alerts.list": { items: [balanceRule] }, "accounts.list": { items: [{ id: 7, platform: "Revolut", name: "Dollars", currency: "USD" }] } });
const alerts = run({ type: Alerts, props: {} });
alerts.all();
await tick();
const rule = alerts.find((e) => e.props.rule?.id === 1);
check("the rule says the limit in dollars", words(rule && run(rule).find((e) => e.props.className === "font-medium")) === "Dollars: balance below $100.00", rule && run(rule).all().map(words));
const form = run(alerts.find((e) => (e.type as { name?: string }).name?.startsWith("RuleDialog") === true)!);
const limit = () => form.find((e) => e.props.id === "r-th" && !!e.props.label)!.props.label;
form.find((e) => "onOpenChange" in e.props)!.props.onOpenChange(true);
form.find((e) => e.props.id === "r-kind" && "onChange" in e.props)!.props.onChange({ target: { value: "low_balance" } });
await tick();
const before = limit();
form.find((e) => e.props.id === "r-acc" && "onChange" in e.props)!.props.onChange({ target: { value: "7" } });
check("the form asks for it in the currency of the chosen account", before === "Balance below" && limit() === "Balance below (USD)", [before, limit()]);

// ---- the months of what investments paid
const holdings = { items: [], totals: { value_eur: 0 }, by_class: {}, by_platform: {}, by_currency: {} };
const paid = { total_eur: 12, by_kind: {}, by_month: [{ period: "2026-07", amount_eur: 12 }], by_asset: [], items: [{ id: 1, kind: "dividend", paid_at: "2026-07-05", amount: 12, currency: "EUR", amount_eur: 12, symbol: "VWCE", asset_name: null, platform: "Broker" }] };
const income = pageText(<Portfolio />, [["portfolio.holdings", holdings], ["portfolio.income", paid], ["portfolio.purchases", { items: [] }]]);
check("months are written as in the other charts", income.includes("Jul ’26: €12.00"), income.slice(0, 900));

// ---- Costs of a car
const year = new Date().getFullYear();
const car = { id: 1, name: "Golf", is_active: true, is_default: true, monthly_budget: 100, month_total: 150, year_total: 150, next_reminder: null };
const overview = { item: car, year, year_total: 150, months_counted: 1, avg_month: 150, years: [year], by_kind: [{ kind: "fuel", total: 150, count: 2 }], costs: [], reminders: [],
  months: [{ period: `${year}-01`, total: 150, by_kind: { fuel: 100, insurance: 50 } }] };
const costsHtml = pageHtml(<Car />, [["vehicles.list", { items: [car] }], ["vehicles.overview", overview, { vehicle_id: 1, year }]]);
check("a month over budget says so in words that can wrap", /<p class="[^"]*flex-wrap[^"]*"><span>[^<]+<\/span><span class="text-destructive">over budget<\/span>/.test(costsHtml), pageText(<Car />, [["vehicles.list", { items: [car] }], ["vehicles.overview", overview, { vehicle_id: 1, year }]]).slice(0, 700));
done();
