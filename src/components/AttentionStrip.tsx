import { Link } from "react-router";
import { AlertTriangle, ChevronRight, Info } from "lucide-react";
import { ErrorState, Panel } from "@/components/finance/ui";
import { useFinance } from "@/lib/api";
import { attentionLine } from "@/lib/attention";
import type { AttentionItem } from "@/lib/finance-types";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

const TONE = { error: "text-destructive", warn: "text-warning", info: "text-muted-foreground" };

/** What needs the owner, under the net worth: one sentence each with one link. Not there when nothing does. */
export function AttentionStrip() {
  const q = useFinance<{ items: AttentionItem[] }>("dashboard.attention", {}, { refetchInterval: 5 * 60_000 });
  if (q.error && !q.data) return <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel>;
  const lines = (q.data?.items ?? []).map(attentionLine).filter((l) => l !== null);
  if (!lines.length) return null;

  return (
    <section aria-labelledby="attention-title" className="card-soft rounded-lg border border-border bg-card p-2 sm:px-3">
      <h2 id="attention-title" className="px-2 pb-1 pt-2 text-[17px] font-semibold leading-tight">{t("attention.title")}</h2>
      <ul className="divide-y divide-border/60">
        {lines.map((l) => {
          const Icon = l.tone === "info" ? Info : AlertTriangle;
          return (
            <li key={l.text}>
              <Link to={l.to} className="group flex min-h-11 items-center gap-3 rounded-sm px-2 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <Icon className={cn("h-5 w-5 shrink-0 self-start sm:self-center", TONE[l.tone])} aria-hidden />
                <span className="flex min-w-0 flex-1 flex-col gap-x-4 sm:flex-row sm:items-center sm:justify-between">
                  <span className="min-w-0">{l.text} </span>
                  <span className="shrink-0 font-medium text-primary underline-offset-4 group-hover:underline">{l.action}</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
