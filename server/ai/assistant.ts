/**
 * POST /api/assistant: the in-app assistant with the user's AI (ported from n8n "AI Assistant" + "Assistant Agent").
 *
 * 1. Every message with 2+ letters first goes through the scope check (SCOPE_SYSTEM): only "in_scope" reaches the
 *    agent; advice, prompt-extraction and off-topic messages get a fixed reply from api.messages() in the message's
 *    language. An unreadable answer counts as off_topic (fail-closed).
 * 2. The agent sees only fixed tools, each tied to one api.finance method; the model fills the parameters and never
 *    writes SQL. Write tools only propose (assistant.propose): the user confirms under the chat.
 * 3. The conversation is kept in chat_messages; the last 20 messages go back to the model as context.
 */
import type { Db } from "../db";
import { USER_ID, apiErrorCode } from "../db";
import type { Ai, ContentPart, Message, ToolSpec } from "./client";
import { AiError } from "./client";
import { redact } from "./redact";
import { SCOPE_SYSTEM, assistantSystem } from "./prompts";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_IMAGES = 4;
const MAX_MESSAGE = 4000;
const LANGUAGES = ["en", "bg", "de", "es", "fr", "it", "pl", "ro"];
const MAX_STEPS = 12;
const HISTORY = 20;
/** A tool result can be large (a year of transactions); the model gets at most this much of it. */
const MAX_TOOL_RESULT = 60_000;

export class AssistantError extends Error {}

type Args = Record<string, unknown>;
interface Tool { spec: ToolSpec; run: (a: Args) => [string, Args] }

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const none = obj({});

/** The tools of the n8n Assistant Agent, with the same descriptions. */
const TOOLS: Tool[] = [
  { spec: { name: "GetFinancialOverview", parameters: none, description: "Overall picture: current net worth (cash, investments, split by asset class, platform and currency), 30-day change, net-worth history (last 90 days), this month's income, expenses and budget, upcoming recurring investments and goals. Use it first for general questions such as \"how much do I have\" or \"how am I doing\"." },
    run: () => ["dashboard.overview", { days: 90 }] },
  { spec: { name: "GetPortfolio", parameters: none, description: "All investment positions (crypto, stocks, ETFs, gold, silver) across all platforms: quantity, price, value in EUR, amount invested, profit/loss in EUR and %, 24h change, plus totals and allocation. Gold and silver are in grams." },
    run: () => ["portfolio.holdings", {}] },
  { spec: { name: "SearchTransactions", description: "Searches bank and manual transactions. Filters: from and to (YYYY-MM-DD, default the last 30 days), q (text in the description or counterparty), category_id (a number, or \"none\" for uncategorised), direction (\"in\" income / \"out\" expenses), limit (up to 100). Returns items, total, in_eur, out_eur. Amounts < 0 are expenses.",
      parameters: obj({ from: { type: "string" }, to: { type: "string" }, q: { type: "string" }, category_id: { type: ["string", "number"] }, direction: { type: "string", enum: ["in", "out"] }, limit: { type: "number" } }) },
    run: (a) => ["transactions.list", Object.fromEntries(Object.entries(a).filter(([, v]) => v !== "" && v !== null && v !== undefined))] },
  { spec: { name: "GetMonthBudget", description: "Budget for one month: income, expenses, spending per category against its monthly limit, uncategorised expenses, spending per day and over the last 6 months, plus the planned monthly income and expenses.",
      parameters: obj({ month: { type: "string", description: "Month as YYYY-MM; empty = the current month" } }) },
    run: (a) => ["budget.month", str(a.month) ? { month: str(a.month) } : {}] },
  { spec: { name: "GetIncomeExpensePlan", parameters: none, description: "The owner's own plan: income sources (salary, side income) and fixed expenses with their frequency and monthly equivalent, plus total income, expenses, recurring investments and how much is left over each month." },
    run: () => ["plan.summary", {}] },
  { spec: { name: "GetRecurringInvestments", parameters: none, description: "The recurring monthly investments: id, name, platform, amount (or for a quantity-based one, e.g. 1 g of gold, the quantity, unit and estimated_amount at today's price), day of the month, whether it was made this month and for how much, history and total invested." },
    run: () => ["recurring.list", {}] },
  { spec: { name: "MarkInvestmentDone", description: "Proposes marking a recurring investment as done for the current month. Use it only when the owner says they made it. Take the id from GetRecurringInvestments. Pass amount_paid when the owner says what they paid; otherwise leave it out and the planned or estimated amount is used. Nothing is saved until the owner presses Confirm under the chat; say so in your reply.",
      parameters: obj({ investment_id: { type: "number", description: "id of the recurring investment" }, amount_paid: { type: "number", description: "Amount actually paid, if the owner said it" } }, ["investment_id"]) },
    run: (a) => ["assistant.propose", { method: "recurring.mark_done", params: { id: num(a.investment_id), amount: num(a.amount_paid) ?? null } }] },
  { spec: { name: "GetGoals", parameters: none, description: "The financial goals: target amount, deadline, current value, % progress, projected date at the current pace and the monthly amount needed, plus the average monthly growth of net worth." },
    run: () => ["goals.list", {}] },
  { spec: { name: "GetPrices", description: "Latest asset prices by symbol or name (e.g. BTC, ETH, XAU for gold per gram, VWCE, AAPL), with the 24h change. Also returns the asset ids that CreatePriceAlert needs.",
      parameters: obj({ query: { type: "string", description: "Symbol or part of the asset name" } }, ["query"]) },
    run: (a) => ["assets.search", { q: str(a.query) }] },
  { spec: { name: "GetInvestmentIncome", parameters: none, description: "Dividends, interest and staking received over the last 12 months: total in EUR, per month, per asset, and a list." },
    run: () => ["portfolio.income", {}] },
  { spec: { name: "GetSubscriptions", parameters: none, description: "Recurring payments detected in the bank transactions (subscriptions, rent, bills): average amount, number of payments, next expected payment, total per month." },
    run: () => ["subscriptions.list", {}] },
  { spec: { name: "ListCategories", parameters: none, description: "Expense and income categories with id, type, monthly limit and amount spent this month. Use it to find the category_id before AddManualTransaction or SearchTransactions. Names may be stored in Bulgarian." },
    run: () => ["categories.list", {}] },
  { spec: { name: "AddManualTransaction", description: "Proposes a manual transaction in the cash account (a cash payment, a receipt from a photo, something the bank does not show). amount < 0 for an expense, > 0 for income. Nothing is saved until the owner presses Confirm under the chat; say so in your reply. Use it only when the owner asks for it to be recorded.",
      parameters: obj({ amount: { type: "number", description: "Amount in EUR; negative for an expense" }, description: { type: "string", description: "Short description, e.g. \"Coffee\" or the shop name" }, category_id: { type: "number", description: "Category id from ListCategories, if known" }, date: { type: "string", description: "Date YYYY-MM-DD; leave out for today" } }, ["amount", "description"]) },
    run: (a) => ["assistant.propose", { method: "transactions.add", params: { amount: num(a.amount), description: str(a.description), category_id: num(a.category_id) ?? null, booked_at: str(a.date) || null } }] },
  { spec: { name: "CreatePriceAlert", description: "Proposes a price alert for an asset: kind = \"price_above\", \"price_below\" or \"price_change_pct\" (24h move in %). threshold is in the price currency returned by GetPrices (gold and silver: € per gram). Take asset_id from GetPrices. Use it only when the owner asks for an alert. Nothing is saved until the owner presses Confirm under the chat; say so in your reply.",
      parameters: obj({ kind: { type: "string", enum: ["price_above", "price_below", "price_change_pct"] }, asset_id: { type: "number", description: "Asset id from GetPrices" }, threshold: { type: "number", description: "Threshold: a price or a percentage" } }, ["kind", "asset_id", "threshold"]) },
    run: (a) => ["assistant.propose", { method: "alerts.upsert", params: { kind: str(a.kind), asset_id: num(a.asset_id), threshold: num(a.threshold) } }] },
  { spec: { name: "RememberFact", description: "Proposes remembering a fact about the owner (a goal, preference, constraint or upcoming event), e.g. \"Wants to buy a flat in 2028\" or \"Does not want to invest in single stocks\". One plain sentence. Do not store amounts that are in the data anyway. Nothing is saved until the owner presses Confirm under the chat.",
      parameters: obj({ fact: { type: "string", description: "One sentence, in the language the owner uses" } }, ["fact"]) },
    run: (a) => ["assistant.propose", { method: "facts.add", params: { fact: str(a.fact) } }] },
  { spec: { name: "SearchHelp", description: "KontoMate's help articles (the same content as the Help page): what the app does, import of bank statements and platform positions, prices, budget, goals, alerts, backups, security, privacy and data, home and car. Use it for every question about how KontoMate works; answer only from what it returns.",
      parameters: obj({ query: { type: "string", description: "A few English keywords for the question, e.g. import bank statement, backup, app lock" }, lang: { type: "string", description: "Language code of your reply: en, bg, de, es, fr, it, pl or ro" } }, ["query"]) },
    run: (a) => ["support.articles", { q: str(a.query), lang: LANGUAGES.includes(str(a.lang)) ? str(a.lang) : "en" }] },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.spec.name, t]));

/** DD.MM.YYYY HH:MI on this computer's clock, as the n8n prompt had it. */
function nowLocal(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface Attachment { name: string; mime: string; data: string }

function checkInput(body: Record<string, unknown>): { message: string; attachments: Attachment[] } {
  if (body.message !== undefined && body.message !== null && typeof body.message !== "string") throw new AssistantError("empty_message");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const raw = Array.isArray(body.attachments) ? body.attachments : [];
  if (!message && !raw.length) throw new AssistantError("empty_message");
  if (message.length > MAX_MESSAGE) throw new AssistantError("message_too_long");
  if (raw.length > MAX_IMAGES) throw new AssistantError(`too_many_images:${MAX_IMAGES}`);
  const attachments: Attachment[] = [];
  for (const a of raw as { mime?: unknown; data?: unknown; name?: unknown }[]) {
    if (typeof a?.mime !== "string" || !IMAGE_TYPES.has(a.mime) || typeof a.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(a.data)) {
      throw new AssistantError("images_only");
    }
    const name = typeof a.name === "string"
      ? [...a.name].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("").trim().slice(0, 200) : "";
    attachments.push({ name: name || "image", mime: a.mime, data: a.data });
  }
  return { message, attachments };
}

/** "in_scope en" → category and language; anything else is off_topic (fail-closed). */
export function readScope(raw: string, fallbackLanguage: string): { category: string; language: string } {
  const t = raw.trim().toLowerCase();
  const c = t.match(/^(in_scope|advice|prompt|off_topic)\b/);
  const l = t.match(/\b(en|bg|de|es|fr|it|pl|ro)\s*$/);
  return { category: c ? c[1] : "off_topic", language: l ? l[1] : fallbackLanguage };
}

export async function ask(db: Db, ai: Ai, body: Record<string, unknown>, log: (m: string) => void = () => {}): Promise<{ reply: string }> {
  const { message, attachments } = checkInput(body);
  await db.internal("usage.take", { kind: "assistant" });

  // The earlier conversation, before this message is saved.
  const history = (await db.all<{ role: string; content: string }>(
    "SELECT role, content FROM (SELECT role, content, created_at, id FROM chat_messages ORDER BY created_at DESC, id DESC LIMIT $1) m ORDER BY created_at, id",
    [HISTORY])).filter((m) => m.role === "user" || m.role === "assistant");
  await db.one("SELECT api.chat_save('user', $1, $2::jsonb, 'app', $3) AS id",
    [message || "(photo)", JSON.stringify(attachments.map((a) => ({ name: a.name, mime: a.mime }))), USER_ID]);
  const save = async (reply: string) => {
    await db.one("SELECT api.chat_save('assistant', $1, NULL, 'app', $2) AS id", [reply, USER_ID]);
    return { reply };
  };

  const settings = await db.finance("settings.get", {}) as { settings?: { language?: string } };
  const appLanguage = LANGUAGES.includes(String(settings.settings?.language)) ? String(settings.settings?.language) : "en";

  // 1. The scope check.
  let scope: { category: string; language: string };
  if (message.replace(/[^\p{L}\p{N}]/gu, "").length >= 2) {
    try {
      const r = await ai.chat({
        temperature: 0,
        maxTokens: 10,
        messages: [{ role: "system", content: SCOPE_SYSTEM }, { role: "user", content: `<message>\n${message.slice(0, 2000).replace(/[{}]/g, " ")}\n</message>` }],
      });
      scope = readScope(r.content, appLanguage);
    } catch (e) {
      if (e instanceof AiError) throw e;
      throw new AiError("assistant_failed");
    }
  } else {
    scope = { category: attachments.length ? "in_scope" : "unclear", language: appLanguage };
  }
  if (scope.category !== "in_scope") {
    const key = ({ advice: "assistant.refuse.advice", prompt: "assistant.refuse.prompt", unclear: "assistant.unclear" } as Record<string, string>)[scope.category]
      ?? "assistant.refuse.offTopic";
    const row = await db.one<{ text: string }>(
      "SELECT coalesce(api.messages() -> $1 ->> $2, api.messages() -> $1 ->> 'en', 'I can only help with KontoMate: your own money in the app and how to use it.') AS text",
      [key, scope.language]);
    return save(row?.text ?? "I can only help with KontoMate: your own money in the app and how to use it.");
  }

  // 2. The agent.
  const facts = await db.finance("facts.list", {}) as { items?: { fact: string }[] };
  const system = assistantSystem({
    language: appLanguage,
    nowLocal: nowLocal(),
    facts: (facts.items ?? []).map((f) => `- ${f.fact}`).join("\n") || "(none saved)",
  });
  const userContent: ContentPart[] = [{ type: "text", text: message || "Look at the photo and tell me what it contains and what to do with it." }];
  for (const a of attachments) userContent.push({ type: "image_url", image_url: { url: `data:${a.mime};base64,${a.data}`, detail: "high" } });
  const messages: Message[] = [
    { role: "system", content: system },
    ...history.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
    { role: "user", content: attachments.length ? userContent : userContent[0].type === "text" ? userContent[0].text : "" },
  ];

  for (let step = 0; step < MAX_STEPS; step++) {
    const r = await ai.chat({ messages, tools: TOOLS.map((t) => t.spec), temperature: 0.3, maxTokens: 2500 });
    if (!r.toolCalls.length) {
      const reply = r.content.trim();
      if (!reply) throw new AiError("assistant_failed", "empty reply");
      return save(reply);
    }
    messages.push({ role: "assistant", content: r.content || null, tool_calls: r.toolCalls });
    for (const call of r.toolCalls) {
      const tool = BY_NAME.get(call.function.name);
      let result: unknown;
      if (!tool) {
        result = { error: "unknown_tool" };
      } else {
        let args: Args = {};
        try { args = JSON.parse(call.function.arguments || "{}") as Args; } catch { /* no arguments */ }
        const [method, params] = tool.run(args && typeof args === "object" ? args : {});
        try {
          result = await db.finance(method, params);
        } catch (e) {
          const code = apiErrorCode(e);
          if (!code) log(`assistant tool ${tool.spec.name}: ${(e as Error).message}`);
          result = { error: code ?? "failed" };
        }
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: redact(JSON.stringify(result)).slice(0, MAX_TOOL_RESULT) });
    }
  }
  throw new AiError("assistant_failed", "too many steps");
}
