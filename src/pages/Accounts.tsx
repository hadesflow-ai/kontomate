import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ArrowLeftRight, CheckCircle2, Landmark, Plus, Receipt, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Account, Category, Transaction, TransactionList, TransferCandidate } from "@/lib/finance-types";
import { bankAccounts, cashTotal, mergeTargets } from "@/lib/accounts";
import { formatDate, formatEur } from "@/lib/format";
import { ConfirmAction, EmptyState, ErrorState, LoadingRows, Money, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { displayName } from "@/lib/seed-names";
import { accountName, asksToAdd, changeFilters, filterQuery, listParams, NO_FILTERS, readFilters, type TxFilters } from "@/lib/transactions";
import { AccountCard } from "@/components/finance/AccountCard";
import { AddAccountDialog } from "@/components/finance/AddAccountDialog";
import { Notice } from "@/components/finance/Notice";
import { TransactionDialog } from "@/components/finance/TransactionDialog";
import { TransactionFilters } from "@/components/finance/TransactionFilters";
import { TransactionTable } from "@/components/finance/TransactionTable";
import { MergeAccount } from "@/components/finance/ImportedAccountActions";

const PAGE = 100;
/** Prices and the bank sync change balances while the page is open. */
const REFRESH = { refetchInterval: 5 * 60_000 };

const Accounts = () => {
  const accounts = useFinance<{ items: Account[] }>("accounts.list", {}, REFRESH);
  const categories = useFinance<{ items: Category[] }>("categories.list");

  // The filters live in the address (src/lib/transactions.ts), so other pages can link to a chosen list.
  const [query, setQuery] = useSearchParams();
  const filters = useMemo(() => readFilters(query), [query]);
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const show = (next: TxFilters) => { setQuery(filterQuery(next), { replace: true }); setPage(0); };
  const chosen = listParams(filters, q);
  const txs = useFinance<TransactionList>("transactions.list", { ...chosen, limit: PAGE, offset: page * PAGE }, { placeholderData: (prev) => prev, ...REFRESH });
  const total = txs.data?.total ?? 0;
  // The last row of the last page was deleted or answered: back to the page before.
  useEffect(() => { if (page > 0 && txs.data && !txs.isPlaceholderData && page * PAGE >= total) setPage(Math.max(0, Math.ceil(total / PAGE) - 1)); }, [page, total, txs.data, txs.isPlaceholderData]);

  // Payments whose direction the bank didn't say, in all years.
  const open = useFinance<TransactionList>("transactions.list", { ...listParams({ ...NO_FILTERS, period: "all", direction: "unknown" }, ""), limit: 1 }).data?.total ?? 0;

  // "Re-categorise these": everything in the chosen category (with the other filters) goes back to the assistant.
  const recategorize = useFinanceMutation<{ reset: number }>("transactions.recategorize");
  const { toast } = useToast();
  const canRecategorize = !!filters.category && filters.category !== "none" && total > 0;

  // The dialog keeps its transaction while it closes.
  const [dialog, setDialog] = useState<{ open: boolean; tx?: Transaction }>({ open: false });

  const all = accounts.data?.items ?? [];
  const visible = all.filter((a) => !a.is_hidden);
  const money = cashTotal(visible);
  const banks = bankAccounts(visible);
  // Accounts from statements that are connected by now: both count until they are merged.
  const twins = visible.flatMap((a) => { const other = all.find((o) => o.id === a.same_as); return other ? [{ a, other }] : []; });
  const [merging, setMerging] = useState<{ open: boolean; account?: Account }>({ open: false });
  // Only the address says whether this dialog is open, so a link to it also works while this page is already there.
  const adding = asksToAdd(query);
  const setAdding = (open: boolean) => setQuery(filterQuery(filters, open), { replace: true });

  // A link to a chosen list, or "Show transactions" on an account, goes on at the list, not at the accounts above it.
  const list = useRef<HTMLDivElement>(null);
  const shown = filterQuery(filters).toString();
  const [goTo, setGoTo] = useState(shown);
  const loading = accounts.isLoading || txs.isLoading || txs.isPlaceholderData; // the page has its full height after these
  useEffect(() => {
    if (!goTo || goTo !== shown || loading || adding) return;
    setGoTo("");
    list.current?.scrollIntoView({ block: "start" });
    list.current?.focus({ preventScroll: true }); // the keyboard goes on there too
  }, [goTo, shown, loading, adding]);
  const showAccount = (id: number) => {
    const next: TxFilters = { ...NO_FILTERS, period: "all", account: String(id) };
    show(next);
    setGoTo(filterQuery(next).toString());
  };

  return (
    <Page title={t("accounts.title")} subtitle={t("accounts.subtitle")}>
      <div className="space-y-4">
        <Panel title={t("accounts.accounts")}
          description={visible.length ? [t("accounts.totalAvailable", { amount: formatEur(money.eur) }), money.unvalued.length && t("accounts.notCounted", { names: money.unvalued.map(accountName).join(", ") })].filter(Boolean).join(". ") : undefined}
          action={banks.length > 0 && <Button size="sm" className="h-11 sm:h-9" onClick={() => setAdding(true)}><Plus /> {t("accounts.addAccount")}</Button>}>
          {accounts.isLoading ? <LoadingRows rows={3} /> : accounts.error ? <ErrorState error={accounts.error} onRetry={() => accounts.refetch()} /> : (
            <div className="space-y-3">
              {twins.map(({ a, other }) => (
                <Notice key={a.id} tone="warning" title={t("accounts.sameTitle", { name: accountName(a), other: accountName(other) })}
                  action={<Button size="sm" variant="outline" className="h-11 shrink-0 sm:h-9" onClick={() => setMerging({ open: true, account: a })}>{t("accounts.mergeConfirm")}</Button>}>
                  <p className="text-muted-foreground">{t("accounts.sameText")}</p>
                </Notice>
              ))}
              {!banks.length && (
                <EmptyState icon={Landmark} title={t("accounts.noAccounts")} text={t("accounts.noAccountsTextImport")}
                  action={(
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button onClick={() => setAdding(true)}><Plus /> {t("accounts.addAccount")}</Button>
                      <Button variant="outline" asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>
                    </div>
                  )} />
              )}
              <ul className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2 xl:grid-cols-3">
                {visible.map((a) => (
                  <AccountCard key={a.id} account={a} all={all} onShow={() => showAccount(a.id)} />
                ))}
              </ul>
            </div>
          )}
        </Panel>

        <TransferSuggestions />

        <div ref={list} tabIndex={-1} className="scroll-mt-20 outline-none">
          <Panel title={t("accounts.transactions")} bodyClassName="mt-4 border-t border-border p-0 sm:p-0"
            action={<Button size="sm" variant="outline" className="h-11 sm:h-9" onClick={() => setDialog({ open: true })}><Plus /> {t("accounts.addTx")}</Button>}>
            {open > 0 && filters.direction !== "unknown" && (
              <div className="border-b border-border p-4 sm:px-5">
                <Notice tone="warning" title={t("accounts.unknownTitle", { count: open })}
                  action={<Button size="sm" variant="outline" className="h-11 shrink-0 sm:h-9" onClick={() => { setQ(""); show({ ...NO_FILTERS, period: "all", direction: "unknown" }); }}>{t("accounts.unknownShow")}</Button>}>
                  <p className="text-muted-foreground">{t("accounts.unknownText")}</p>
                </Notice>
              </div>
            )}
            <TransactionFilters filters={filters} onChange={(c) => show(changeFilters(filters, c))} search={q} onSearch={(v) => { setQ(v); setPage(0); }}
              accounts={all} categories={categories.data?.items ?? []} askDirection={open > 0} />

            {txs.isLoading ? <div className="p-4"><LoadingRows rows={6} /></div> : txs.error ? <ErrorState error={txs.error} onRetry={() => txs.refetch()} /> : txs.data && txs.data.items.length ? (
              <div aria-busy={txs.isPlaceholderData} className={cn("transition-opacity", txs.isPlaceholderData && "opacity-60")}>
                <div className="flex flex-wrap gap-x-6 gap-y-1 border-b border-border px-4 py-2.5 text-sm sm:px-5">
                  <span className="text-muted-foreground">{t("accounts.txCount", { count: total })}</span>
                  <span>{t("common.income")} <Money value={txs.data.in_eur} className="text-success" /></span>
                  <span>{t("common.expenses")} <Money value={txs.data.out_eur} /></span>
                  {canRecategorize && (
                    <ConfirmAction
                      trigger={<Button size="sm" variant="ghost" className="-my-1 ml-auto h-7"><RotateCcw /> {t("accounts.recategorize")}</Button>}
                      title={t("accounts.recategorizeTitle", { count: total })} description={t("accounts.recategorizeText")}
                      confirmLabel={t("accounts.recategorize")} pending={recategorize.isPending}
                      onConfirm={() => recategorize.mutate(chosen, {
                        onSuccess: (r) => { toast({ title: t("accounts.recategorized", { count: r.reset }) }); show(changeFilters(filters, { category: "none" })); },
                        onError: (e) => toast({ title: t("plan.notSaved"), description: e.message, variant: "destructive" }),
                      })} />
                  )}
                </div>
                <TransactionTable items={txs.data.items} categories={categories.data?.items ?? []} onOpen={(tx) => setDialog({ open: true, tx })} />
                {total > PAGE && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm sm:px-5">
                    <span className="text-muted-foreground">{t("accounts.range", { from: page * PAGE + 1, to: Math.min((page + 1) * PAGE, total), total })}</span>
                    <div className="flex gap-2">
                      <Button variant="outline" size="sm" className="h-11 sm:h-9" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t("accounts.previous")}</Button>
                      <Button variant="outline" size="sm" className="h-11 sm:h-9" disabled={(page + 1) * PAGE >= total} onClick={() => setPage((p) => p + 1)}>{t("accounts.next")}</Button>
                    </div>
                  </div>
                )}
              </div>
            ) : filters.direction === "unknown" ? (
              <EmptyState icon={CheckCircle2} title={t("accounts.unknownDone")} action={<Button variant="outline" onClick={() => show(NO_FILTERS)}>{t("accounts.showUsual")}</Button>} />
            ) : (
              <EmptyState icon={Receipt} title={t("accounts.noTx")} text={t(filters.period === "all" ? "accounts.noTxAll" : "accounts.noTxText")}
                action={(
                  <div className="flex flex-wrap justify-center gap-2">
                    {filters.period !== "all" && <Button variant="outline" onClick={() => show(changeFilters(filters, { period: "all" }))}>{t("accounts.showAllTime")}</Button>}
                    <Button variant="outline" asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>
                  </div>
                )} />
            )}
          </Panel>
        </div>
      </div>
      <AddAccountDialog open={adding} onOpenChange={setAdding} />
      {merging.account && <MergeAccount account={merging.account} targets={mergeTargets(merging.account, all)} open={merging.open} onOpenChange={(open) => setMerging((m) => ({ ...m, open }))} />}
      <TransactionDialog open={dialog.open} tx={dialog.tx} onOpenChange={(o) => setDialog((d) => ({ ...d, open: o }))}
        accounts={all} categories={categories.data?.items ?? []} account={filters.account} />
    </Page>
  );
};

/**
 * Money out of one own account and the same money into another within a few days (transfers.candidates).
 * Link: both become a transfer, so neither counts as spending or income. Not a transfer: never offered again.
 */
function TransferSuggestions() {
  const q = useFinance<{ total: number; items: TransferCandidate[] }>("transfers.candidates");
  const link = useFinanceMutation("transfers.link");
  const dismiss = useFinanceMutation("transfers.dismiss");
  const { toast } = useToast();
  // A quick second tap can fire before React re-renders with isPending, and the list stays stale while it
  // reloads after a link: the ref blocks the first, isFetching the second (04.12.2026, internal errors on fast taps).
  const inFlight = useRef(false);
  const items = q.data?.items ?? [];
  if (!items.length) return null;
  const busy = link.isPending || dismiss.isPending || q.isFetching;
  const once = (run: (done: () => void) => void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    run(() => { inFlight.current = false; });
  };
  const fail = (e: Error) => toast({ title: t("transfers.notSaved"), description: e.message, variant: "destructive" });
  return (
    <Panel title={t("transfers.title", { count: q.data?.total ?? items.length })} description={t("transfers.text")} bodyClassName="p-0">
      <ul id="transfers" className="divide-y divide-border">
        {items.map((c) => {
          const ids = { out_id: c.out.id, in_id: c.in.id };
          return (
            <li key={`${c.out.id}-${c.in.id}`} className="flex flex-col gap-3 px-4 py-3 text-sm sm:flex-row sm:items-center sm:px-5">
              <span className="icon-tile hidden h-9 w-9 shrink-0 bg-secondary text-foreground sm:flex"><ArrowLeftRight className="h-4 w-4" aria-hidden /></span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {t("transfers.fromTo", { from: displayName(c.out.account_name), to: displayName(c.in.account_name) })}
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  <span className="stat-number">{formatDate(c.out.booked_at)}</span>
                  {c.in.booked_at !== c.out.booked_at && <>{" → "}<span className="stat-number">{formatDate(c.in.booked_at)}</span></>}
                  {" · "}{c.out.counterparty || c.out.description || t("accounts.noDescription")}
                </p>
              </div>
              <div className="flex shrink-0 items-center justify-between gap-2 sm:justify-end">
                <Money value={-c.out.amount} currency={c.out.currency} />
                {c.in.currency !== c.out.currency && <span className="text-xs text-muted-foreground">→ <Money value={c.in.amount} currency={c.in.currency} /></span>}
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" disabled={busy}
                    onClick={() => once((done) => dismiss.mutate(ids, { onError: fail, onSettled: done }))}>{t("transfers.dismiss")}</Button>
                  <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => once((done) => link.mutate(ids, { onSuccess: () => toast({ title: t("transfers.linked") }), onError: fail, onSettled: done }))}>{t("transfers.link")}</Button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export default Accounts;
