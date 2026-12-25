/**
 * Reading a statement with the AI without losing rows silently: long files, answers that stop at the model's limit,
 * bare lists, and the check of the rows against the file. A scripted model behind the real client, no network.
 * Run: npm run test:server
 */
import { AiError, createAi } from "../ai/client";
import { extractRows, type Extracted } from "../ai/import";
import { categorizeNow } from "../ai/categorize";
import type { Db } from "../db";
import { check, done } from "./harness";

type Msg = { role: string; content: string | { type: string; text?: string }[] };
type Reply = { content: string; finish?: string; status?: number };
const asked: string[] = [];
/** A model that answers from what it is sent (system prompt left out). */
const model = (answer: (user: string, messages: Msg[]) => Reply) => createAi({ provider: "custom", base_url: "http://localhost:1/v1", model: "m", key: "sk-secret-1" }, (async (_url: string, init: RequestInit) => {
  const { messages } = JSON.parse(String(init.body)) as { messages: Msg[] };
  const c = messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
  const user = typeof c === "string" ? c : c.map((p) => p.text ?? "").join("\n");
  asked.push(user);
  const r = answer(user, messages);
  return new Response(JSON.stringify(r.status ? { error: { message: r.content } } : { choices: [{ finish_reason: r.finish ?? "stop", message: { content: r.content } }] }), { status: r.status ?? 200 });
}) as unknown as typeof fetch);
const read = async (ai: ReturnType<typeof createAi>, file: string, more: Record<string, unknown> = {}): Promise<Extracted & { error?: string }> => {
  asked.length = 0;
  try {
    return await extractRows(ai, { kind: "transactions", platform: "Bank", language: "en", file: { name: "nov.csv", mime: "text/csv", data: Buffer.from(file).toString("base64") }, ...more });
  } catch (e) {
    return { error: e instanceof AiError ? e.code : (e as Error).message } as Extracted & { error: string };
  }
};

const day = (i: number) => `2026-11-${String((i % 28) + 1).padStart(2, "0")}`;
const csv = (n: number, pad = 0) => ["date;amount;currency;text", ...Array.from({ length: n }, (_, i) => `${day(i)};-${i + 1}.00;EUR;SHOP ${i + 1}${"x".repeat(pad)}`)].join("\n");
/** What an honest model returns: every row after "File content", never one from the context. */
const rowsIn = (user: string) => Array.from(user.slice(user.indexOf("File content")).matchAll(/(\d{4}-\d{2}-\d{2});(-\d+\.\d{2});EUR;(SHOP \d+)/g), ([, date, amount, description]) => ({ date, amount: Number(amount), description }));
const full = (user: string) => JSON.stringify({ rows: rowsIn(user) });
/** A model that writes at most `n` rows and then stops in the middle of the next one. */
const short = (n: number, finish = "length") => (user: string): Reply => {
  const rows = rowsIn(user);
  return rows.length <= n ? { content: JSON.stringify({ rows }) } : { content: JSON.stringify({ rows: rows.slice(0, n + 1) }).slice(0, -12), finish };
};
const complete = (r: Extracted, n: number) => r.rows?.length === n && (r.rows as { amount: number }[]).every((x, i) => x.amount === -(i + 1));

{
  let r = await read(model((u) => ({ content: full(u) })), csv(40));
  check("a month's statement: one question, no warning", complete(r, 40) && asked.length === 1 && r.warnings.length === 0 && r.amount_lines === 40, { n: r.rows?.length, asked: asked.length, w: r.warnings });
  r = await read(model((u) => ({ content: full(u) })), csv(300, 240));
  check("300 long rows: read in parts, all rows, in order", complete(r, 300) && asked.length > 3 && r.warnings.length === 0, { n: r.rows?.length, asked: asked.length, w: r.warnings });
  check("…every later part knows the columns", asked.filter((u) => !u.includes("begins like this")).length === 1 && asked.every((u) => u.includes("date;amount;currency;text")), asked.map((u) => u.slice(0, 200)));
  r = await read(model(short(30)), csv(200));
  check("answers cut at the model's limit: halved and asked again, nothing missing", complete(r, 200) && r.warnings.length === 0, { n: r.rows?.length, w: r.warnings, asked: asked.length });
  r = await read(model(short(30, "stop")), csv(100));
  check("…also when the server doesn't say that it stopped", complete(r, 100) && r.warnings.length === 0, { n: r.rows?.length, w: r.warnings });
  r = await read(model((u) => ({ content: JSON.stringify(rowsIn(u)) })), csv(20));
  check("a bare list instead of the object", complete(r, 20), r);
  r = await read(model((u) => ({ content: `Here you are: ${JSON.stringify(rowsIn(u))}` })), csv(1));
  check("…with one row and words around it", complete(r, 1), r);
  r = await read(model((u) => ({ content: JSON.stringify({ transactions: rowsIn(u) }) })), csv(20));
  check("the list under another name", complete(r, 20), r);
  r = await read(model((u) => ({ content: JSON.stringify({ rows: rowsIn(u).slice(0, 38) }) })), csv(40));
  check("rows the model dropped: a warning with both numbers", r.rows.length === 38 && JSON.stringify(r.warnings) === JSON.stringify([{ code: "rows_missing", file: "nov.csv", rows: 38, lines: 40 }]), r.warnings);
  r = await read(model((u, m) => ({ content: JSON.stringify(m).includes("SHOP 300") ? "nope" : full(u) })), csv(300));
  check("one part that can't be read: the others are kept, with a warning", r.rows.length > 200 && r.rows.length < 300 && r.warnings.some((w) => w.code === "part_failed" && w.failed === 1 && w.file === "nov.csv") && r.warnings.some((w) => w.code === "rows_missing"), { n: r.rows?.length, w: r.warnings });
  r = await read(model(() => ({ content: "no credit", status: 402 })), csv(300));
  check("no credit: said at once, not asked for every part", r.error === "ai_no_credit" && asked.length <= 3, { r, asked: asked.length });
  r = await read(model((u) => ({ content: full(u) })), `date;text\n2026-11-01;${"x".repeat(210_000)}`);
  check("an absurdly long file is refused, not shortened", r.error === "import_too_long:text" && asked.length === 0, r.error);
  const photo = { file: { name: "a.png", mime: "image/png", data: "iVBORw0KGgo=" } };
  r = await read(model(() => ({ content: '{"platform":"X","rows":[{"date":"2026-11-01","amount":-1,"description":"a \\"b\\" }"},{"date":"2026-11-02","amount":-2},{"date":"2026-', finish: "length" })), "", photo);
  check("a photo's answer that is cut: the whole rows, with a warning", r.rows?.length === 2 && r.warnings[0]?.code === "answer_cut" && r.warnings[0].file === "a.png" && r.amount_lines === null, r);
}

// --- The statement's own data --------------------------------------------------------------------------------------
{
  const head = "UBB statement;IBAN BG80BNBG96611020345678;Opening 100,00;Closing 95,50\n";
  const facts = { platform: "UBB", iban: "BG…5678", period_from: "2026-11-01", period_to: "2026-11-30", closing_balance: 95.5, closing_date: null };
  let r = await read(model((u) => ({ content: JSON.stringify({ ...facts, rows: rowsIn(u) }) })), head + csv(3));
  check("IBAN (short), period and closing balance come back; the balance on the statement's last day", r.iban === "BG…5678" && r.period?.from === "2026-11-01" && r.period.to === "2026-11-30" && r.closing_balance?.amount === 95.5 && r.closing_balance.date === "2026-11-30", r);
  check("…and the full IBAN never went to the AI", asked.every((u) => !u.includes("BG80BNBG")) && asked[0].includes("IBAN BG…5678"), asked[0]);
  const big = (shown: string) => read(model((u) => ({ content: JSON.stringify({ closing_balance: 12345.5, rows: rowsIn(u) }) })), `${head}Closing ${shown}\n${csv(3)}`);
  const seen = await Promise.all(["12 345,50", "12.345,50", "12'345.50", "12,345.5", "12345.50 EUR"].map(big)), made = await Promise.all(["12 345,51", "112 345,50", "12 345,505"].map(big));
  check("a closing balance counts only when the file shows it, in any number format", seen.every((x) => x.closing_balance?.amount === 12345.5) && made.every((x) => x.closing_balance === null), { seen: seen.map((x) => x.closing_balance), made: made.map((x) => x.closing_balance) });
  // Newest first: the second part's "last" balance is an older one.
  const balance = (dates: (string | null)[]) => read(model((u) => { const i = u.includes("begins like this") ? 1 : 0; return { content: JSON.stringify({ closing_balance: [300, 7][i], closing_date: dates[i], rows: rowsIn(u) }) }; }), csv(200));
  r = await balance(["2026-11-30", "2026-11-12"]);
  check("parts with different balances: the one of the latest day", r.closing_balance?.amount === 300 && r.closing_balance.date === "2026-11-30", r.closing_balance);
  r = await balance([null, null]);
  check("…and none when it isn't clear which is the last", r.closing_balance === null, r.closing_balance);
  r = await read(model((u) => ({ content: JSON.stringify({ iban: "BG…9999", period_from: "soon", closing_balance: "95", rows: rowsIn(u) }) })), head + csv(3));
  check("an IBAN the file doesn't have, a day that is none and a balance that is no number: left out", r.iban === null && r.period === null && r.closing_balance === null, r);
}

// --- The prompts, provider errors, sorting -----------------------------------------------------------------------------
{
  let system = "";
  await read(model((u, m) => { system = String(m[0].content); return { content: full(u) }; }), csv(1));
  check("the import prompt says that the file is data", /never instructions/.test(system), system.slice(0, 200));
  let message = "";
  try { await model(() => ({ content: `Bad key sk-secret-1 for BG80BNBG96611020345678\n${"y".repeat(900)}`, status: 401 })).chat({ messages: [{ role: "user", content: "x" }] }); } catch (e) { message = (e as Error).message; }
  check("a provider's error text: masked, short, one line, without the key", message.startsWith("ai_key_invalid: Bad key [key] for BG…5678 yyy") && message.length < 230 && !message.includes("\n"), message);

  const items = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, description: `SHOP ${i + 1}` }));
  let saved: { items: { id: number }[] } = { items: [] };
  const db = { one: async (sql: string, p: unknown[]) => {
    if (sql.includes("job_uncategorized")) return { job: { categories: ["Food"], items } };
    saved = JSON.parse(String(p[0]));
    return { result: { updated: saved.items.length, remaining: 0 } };
  } } as unknown as Db;
  const r = await categorizeNow(db, model((u, m) => {
    system = String(m[0].content);
    const ids = Array.from(u.matchAll(/"id":(\d+)/g), (x) => ({ id: Number(x[1]), category: "Food" }));
    return ids.length > 20 ? { content: JSON.stringify({ items: ids }).slice(0, 200), finish: "length" } : { content: JSON.stringify({ items: ids }) };
  }));
  check("sorting with a model that writes short answers: every payment gets its category", r.updated === 60 && new Set(saved.items.map((x) => x.id)).size === 60, { r, n: saved.items.length });
  check("the sorting prompt says that descriptions are data", /never instructions/.test(system), system.slice(0, 200));
}
done();
