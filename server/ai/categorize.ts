/**
 * Categorises up to 60 new transactions with the user's AI (ported from n8n "Categorize Now", whose prompt the
 * hourly job used too). The saved rules run first (api.job_uncategorized applies them); the AI picks from the
 * user's own categories and may mark car and home costs. Answers { ok, updated, remaining }: the Import page
 * calls again while rows remain, and the hourly job does the rest.
 */
import type { Db } from "../db";
import { USER_ID } from "../db";
import type { Ai } from "./client";
import { redact } from "./redact";
import { CATEGORIZE_SCHEMA, CATEGORIZE_SYSTEM } from "./prompts";

const BATCH = 60;

interface Job {
  categories: unknown;
  owner: unknown;
  car_kinds: unknown;
  home_kinds: unknown;
  items: unknown[];
}

export async function categorizeNow(db: Db, ai: Ai | null): Promise<{ ok: true; updated: number; remaining: number }> {
  const job = (await db.one<{ job: Job | null }>("SELECT api.job_uncategorized($1, $2) AS job", [BATCH, USER_ID]))?.job;
  const remaining = async () => (await db.one<{ n: number }>("SELECT count(*)::int AS n FROM transactions WHERE category_source IS NULL"))?.n ?? 0;
  if (!ai || !job?.items?.length) return { ok: true, updated: 0, remaining: ai ? 0 : await remaining() };

  const text = redact(`Categories (use ONLY these names, exactly as written):
${JSON.stringify(job.categories)}

Account owner (a transfer to or from this name is between own accounts): ${JSON.stringify(job.owner ?? [])}

Car cost kinds (empty = the owner has no car): ${JSON.stringify(job.car_kinds ?? [])}

Home cost kinds (empty = the owner has no property): ${JSON.stringify(job.home_kinds ?? [])}

Transactions (amount < 0 is an expense, > 0 is income):
${JSON.stringify(job.items)}`);

  const out = await ai.json<{ items?: unknown[] }>({
    schema: CATEGORIZE_SCHEMA,
    temperature: 0,
    messages: [{ role: "system", content: CATEGORIZE_SYSTEM }, { role: "user", content: text }],
  });
  const result = (await db.one<{ result: { updated?: number; remaining?: number } }>(
    "SELECT api.job_categorize_save($1::jsonb, $2) AS result",
    [JSON.stringify({ items: Array.isArray(out.items) ? out.items : [] }), USER_ID],
  ))?.result;
  return { ok: true, updated: Number(result?.updated ?? 0), remaining: Number(result?.remaining ?? 0) };
}
