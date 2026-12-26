import { useMemo, useState } from "react";
import { Link } from "react-router";
import { BookOpen, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useFinance } from "@/lib/api";
import { EmptyState, ErrorState, LoadingRows, Page, Panel } from "@/components/finance/ui";
import { getLanguage, t } from "@/i18n";

/** Help: the help articles, searched on this computer (support.articles). Questions and bugs go to Feedback. */
interface Article { slug: string; title: string; body: string }

const Support = () => {
  const articles = useFinance<{ items: Article[] }>("support.articles", { lang: getLanguage() });
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = articles.data?.items ?? [];
    return q ? all.filter((a) => (a.title + " " + a.body).toLowerCase().includes(q)) : all;
  }, [articles.data, query]);

  return (
    <Page title={t("support.title")} subtitle={t("support.subtitle")}>
      <div className="grid grid-cols-1 gap-4">
        <Panel title={t("support.articles")} description={t("support.articlesText")}>
          <div className="relative mb-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("support.searchArticles")} aria-label={t("support.searchArticles")} className="pl-9" />
          </div>
          {articles.isLoading ? <LoadingRows rows={4} /> : articles.error ? <ErrorState error={articles.error} onRetry={() => articles.refetch()} /> : !shown.length ? (
            <EmptyState icon={BookOpen} title={t("support.noArticles")}
              action={<Button asChild variant="outline"><Link to="/feedback">{t("support.reportProblem")}</Link></Button>} />
          ) : (
            <ul className="divide-y divide-border/60">
              {shown.map((a) => (
                <li key={a.slug}>
                  <details className="group py-2.5">
                    <summary className="cursor-pointer list-none text-sm font-semibold marker:hidden">
                      <span className="flex items-center justify-between gap-2">{a.title}<span className="text-muted-foreground transition-transform group-open:rotate-90" aria-hidden>›</span></span>
                    </summary>
                    <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{a.body}</p>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </Page>
  );
};

export default Support;
