import { useCallback, useState, useSyncExternalStore } from "react";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { formatDate } from "@/lib/format";
import { isStaleOnScreen, staleSince } from "@/lib/query-client";
import { cn } from "@/lib/utils";
import { intlLocale, t } from "@/i18n";

/** "14:05" today, with the date on any other day (the app can stay open overnight). */
function when(ms: number): string {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" })
    : formatDate(d.toISOString(), true);
}

/** A quiet note while a page shows data it couldn't refresh. The data itself stays (src/lib/query-client.ts). */
export function StaleNotice({ className }: { className?: string }) {
  const client = useQueryClient();
  const since = useSyncExternalStore(
    useCallback((onChange: () => void) => client.getQueryCache().subscribe(notifyManager.batchCalls(onChange)), [client]),
    () => staleSince(client),
  );
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    await client.refetchQueries({ predicate: isStaleOnScreen });
    setBusy(false);
  };
  return (
    // The live region is always there: a screen reader only reads what appears inside one.
    <div role="status" className={cn("fixed bottom-6 left-4 right-20 z-30 flex justify-center md:left-64 md:right-0", since ? "" : "pointer-events-none", className)}>
      {since > 0 && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-popover px-4 py-2 text-sm text-popover-foreground shadow-elevated">
          {t("common.staleData", { when: when(since) })}
          <button type="button" onClick={() => void retry()} disabled={busy}
            className="tap-target inline-flex items-center gap-1.5 rounded-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <RefreshCw className={cn("h-4 w-4", busy && "animate-spin")} aria-hidden /> {t("common.retry")}
          </button>
        </p>
      )}
    </div>
  );
}
