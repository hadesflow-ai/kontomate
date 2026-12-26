import type { AttentionItem } from "@/lib/finance-types";
import { formatDate, formatEur } from "@/lib/format";
import { displayName } from "@/lib/seed-names";
import { t } from "@/i18n";

export interface AttentionLine {
  text: string;
  /** What the link does, e.g. "Reconnect". */
  action: string;
  to: string;
  tone: "error" | "warn" | "info";
}

/** One item of dashboard.attention as a sentence with a link; null for what is told elsewhere or isn't known here. */
export function attentionLine(item: AttentionItem): AttentionLine | null {
  /** "Test Bank", or "Test Bank and 2 more". */
  const named = (p: { name: string; count: number }) =>
    p.count > 1 ? t("attention.andMore", { name: displayName(p.name), count: p.count - 1 }) : displayName(p.name);

  switch (item.code) {
    case "connection_broken":
      return item.params.expired
        ? { text: t("attention.expired", { name: named(item.params) }), action: t("connections.reconnect"), to: item.link, tone: "error" }
        : { text: t("attention.failed", { name: named(item.params) }), action: t("attention.why"), to: item.link, tone: "error" };
    case "consent_ending": {
      const p = { name: displayName(item.params.name), date: formatDate(item.params.date), count: item.params.count };
      return { text: t(p.count > 1 ? "attention.consentEndingMany" : "attention.consentEnding", p), action: t("attention.renew"), to: item.link, tone: "warn" };
    }
    case "direction_unknown":
      return { text: t("attention.direction", { count: item.params.count }), action: t("attention.check"), to: item.link, tone: "warn" };
    case "same_account":
      return { text: t("attention.sameAccount", { name: named(item.params) }), action: t("accounts.mergeConfirm"), to: item.link, tone: "warn" };
    case "transfers_suggested":
      return { text: t("transfers.title", { count: item.params.count }), action: t("attention.check"), to: item.link, tone: "info" };
    case "budget_over": {
      const p = { name: displayName(item.params.name), amount: formatEur(item.params.over_eur), count: item.params.count };
      return { text: t(p.count > 1 ? "attention.budgetOverMany" : "attention.budgetOver", p), action: t("attention.openBudget"), to: item.link, tone: "warn" };
    }
    case "uncategorized":
      // The newest one may be from last month: open the budget there.
      return { text: t("attention.uncategorized", { count: item.params.count }), action: t("attention.categorise"), to: `${item.link}?month=${item.params.month}`, tone: "info" };
    default:
      // "unvalued" is told beside the net worth and the month's amounts (Dashboard.tsx).
      return null;
  }
}
