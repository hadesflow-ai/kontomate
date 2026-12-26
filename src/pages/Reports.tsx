import { Link, useSearchParams } from "react-router";
import { FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useFinance } from "@/lib/api";
import { formatDate, formatPeriod } from "@/lib/format";
import { EmptyState, ErrorState, LoadingRows, Page, Panel } from "@/components/finance/ui";
import { Markdown } from "@/components/finance/Markdown";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

interface ReportListItem { period: string; created_at: string }
interface Report { period: string; content: string; created_at: string }

/** Monthly AI reports (KontoMate - Monthly Report runs on the 1st of each month). */
const Reports = () => {
  const [params, setParams] = useSearchParams();
  const list = useFinance<{ items: ReportListItem[] }>("reports.list");
  const selected = params.get("period") || list.data?.items[0]?.period || "";
  const report = useFinance<{ item: Report }>("reports.get", { period: selected }, { enabled: !!selected });

  return (
    <Page title={t("reports.title")} subtitle={t("reports.subtitle")}>
      {list.isLoading ? <LoadingRows rows={4} /> : list.error ? <Panel><ErrorState error={list.error} onRetry={() => list.refetch()} /></Panel> : list.data?.items.length ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[14rem_minmax(0,1fr)]">
          <nav aria-label={t("reports.months")}>
            <ul className="flex gap-2 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible modern-scrollbar">
              {list.data.items.map((r) => (
                <li key={r.period} className="shrink-0">
                  <button type="button" onClick={() => setParams({ period: r.period })} aria-current={r.period === selected ? "page" : undefined}
                    className={cn("w-full rounded-md border px-3 py-2 text-left text-sm capitalize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      r.period === selected ? "border-foreground/60 bg-card font-medium text-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground")}>
                    {formatPeriod(r.period)}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
          <Panel title={<span className="capitalize">{formatPeriod(selected)}</span>} description={report.data ? t("reports.created", { date: formatDate(report.data.item.created_at, true) }) : undefined}>
            {report.isLoading ? <LoadingRows rows={8} /> : report.error || !report.data ? <ErrorState error={report.error} onRetry={() => report.refetch()} /> : (
              <article className="max-w-prose"><Markdown text={report.data.item.content} /></article>
            )}
          </Panel>
        </div>
      ) : (
        <Panel><EmptyState icon={FileText} title={t("reports.empty")} text={t("reports.emptyText")}
          action={<Button asChild variant="outline"><Link to="/settings">{t("reports.toSettings")}</Link></Button>} /></Panel>
      )}
    </Page>
  );
};

export default Reports;
