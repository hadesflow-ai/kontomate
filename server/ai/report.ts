/**
 * The monthly report (ported from n8n "Monthly Report"): last month's figures from api.job_monthly_stats, written
 * up by the user's AI in the user's language. Without an AI key, or if the AI fails, the report is written from
 * the same figures by api.demo_report (the same sections, no prose), so a month never goes without one.
 */
import type { Db } from "../db";
import { USER_ID } from "../db";
import type { Ai } from "./client";
import { REPORT_SYSTEM } from "./prompts";

export async function writeMonthlyReport(db: Db, ai: Ai | null, period: string, log: (m: string) => void = () => {}): Promise<void> {
  const stats = (await db.one<{ stats: (Record<string, unknown> & { language?: string; cashflow?: unknown }) | null }>(
    "SELECT api.job_monthly_stats($1, $2) AS stats", [period, USER_ID]))?.stats;
  if (!stats) return;
  if (stats.has_data === false) { log(`monthly report: no data in ${period}, nothing written`); return; }
  const enabled = await db.one<{ on: boolean }>(
    "SELECT coalesce((api.finance('settings.get', '{}', $1) -> 'settings' ->> 'monthly_report_enabled')::boolean, true) AS on", [USER_ID]);
  if (enabled?.on === false) return;

  let content: string | null = null;
  if (ai) {
    try {
      await db.internal("usage.take", { kind: "monthly_report" });
      const r = await ai.chat({
        temperature: 0.3,
        maxTokens: 3000,
        messages: [
          { role: "system", content: REPORT_SYSTEM },
          { role: "user", content: `Language code: ${stats.language ?? "en"}\n\nMonth data (EUR):\n${JSON.stringify(stats)}` },
        ],
      });
      content = r.content.trim() || null;
    } catch (e) {
      log(`monthly report: AI failed, writing it from the figures: ${(e as Error).message}`);
    }
  }
  if (content) {
    await db.one("SELECT api.job_save_report($1::jsonb, $2)", [JSON.stringify({ period, content, stats: stats.cashflow ?? null }), USER_ID]);
  } else {
    await db.one(
      "SELECT api.job_save_report(jsonb_build_object('period', $1::text, 'content', api.demo_report($2::jsonb), 'stats', $2::jsonb), $3)",
      [period, JSON.stringify(stats), USER_ID]);
  }
}
