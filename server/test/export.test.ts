/**
 * The export of everything (Settings → Download my data): with many payments too, and the same file as when the
 * database built it in one piece. Run: npm run test:server
 */
import { SCHEMA } from "../app";
import { openDb } from "../db";
import { createRoutes, type Body } from "../routes";
import { check, done } from "./harness";

const db = await openDb({ schema: SCHEMA });
const finance = createRoutes({ db })["POST /api/finance"];
type Export = Record<string, unknown> & { transactions: Body[] };
const download = async () => (await finance({ method: "data.export", params: {} }))[1] as Export;
const count = async (table: string) => (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))!.n;

await db.finance("demo.load");
await db.finance("settings.set", { key: "own_names", value: ["Ana Ilieva"] });
{
  // As api.f_data__export did it in one go.
  const { whole } = (await db.one<{ whole: Export }>(`SELECT jsonb_build_object('exported_at', now(), 'settings', (SELECT jsonb_object_agg(key, value) FROM user_settings),
    'assets', (SELECT jsonb_agg(to_jsonb(x)) FROM assets x WHERE x.owner_user_id IS NOT NULL OR x.id IN (SELECT asset_id FROM holdings UNION SELECT asset_id FROM watchlist)))
    || (SELECT jsonb_object_agg(t, false) FROM unnest(array_remove(api.user_tables(), 'user_settings')) t) AS whole`))!;
  for (const table of Object.keys(whole).filter((k) => whole[k] === false)) {
    whole[table] = (await db.one<{ r: unknown }>(`SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]') AS r FROM ${table} x`))!.r;
  }
  const got = await download();
  const sorted = (v: unknown) => (Array.isArray(v) ? v.map((x) => JSON.stringify(x)).sort().join("\n") : JSON.stringify(v));
  check("the same parts in the same order", Object.keys(got).join() === Object.keys(whole).join(), [Object.keys(got), Object.keys(whole)]);
  check("with the same content", Object.keys(whole).filter((k) => k !== "exported_at" && sorted(got[k]) !== sorted(whole[k])).length === 0, Object.keys(whole).filter((k) => sorted(got[k]) !== sorted(whole[k])));
  check("and the time it was made", /^\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d$/.test(String(got.exported_at)), got.exported_at);
  check("the demo has something to export", got.transactions.length > 50 && (got.settings as Body).own_names !== undefined, got.transactions.length);
}

// 40,000 payments as banks describe them and a long chat: each more than the database can answer with at once.
{
  await db.asOwner("INSERT INTO chat_messages (user_id, role, content) SELECT 1, 'assistant', repeat('Отговор ', 1200) || g FROM generate_series(1, 1200) g");
  const before = await count("transactions");
  await db.asOwner(`INSERT INTO transactions (user_id, account_id, external_id, booked_at, amount, currency, description, counterparty)
    SELECT 1, (SELECT min(id) FROM accounts), 'many-' || g, DATE '2026-12-10' - (g % 2900), -round((1 + (g * 7907 % 9000) / 100.0)::numeric, 2), 'EUR',
      'Транзакция с ДК 5168, Покупка на ПОС, LIDL 118 SOFIA ' || g, 'LIDL BULGARIA EOOD' FROM generate_series(1, 40000) g`);
  const all = await download().catch((e: Error) => ({ transactions: [], error: e.message }) as unknown as Export);
  const ids = new Set(all.transactions.map((t) => t.id));
  check("40,000 payments: every one is in the export, once", ids.size === before + 40_000 && all.transactions.length === ids.size, [all.transactions.length, ids.size, all.error]);
  const chat = (all.chat_messages ?? []) as Body[];
  check("and every chat message, in the order they were written", chat.length === await count("chat_messages") && chat.every((m, i) => !i || Number(m.id) > Number(chat[i - 1].id)), chat.length);
  check("the app still answers afterwards", await db.finance("accounts.list").then(() => true, () => false), "the database is gone");
}
done();
