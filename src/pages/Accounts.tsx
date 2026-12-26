import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ArrowLeftRight, CheckCircle2, CreditCard, Landmark, Loader2, Plus, Receipt, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Account, Category, Transaction, TransactionList, TransferCandidate } from "@/lib/finance-types";
import { formatDate, formatEur, PROVIDER_LABEL, todayIso } from "@/lib/format";
import { ConfirmAction, EmptyState, ErrorState, LoadingRows, Money, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { accountLabel, displayName } from "@/lib/seed-names";
import { amountError, dateError, invalidProps, numText, parseNum } from "@/lib/validate";
import { changeFilters, filterQuery, listParams, NO_FILTERS, readFilters, type TxFilters } from "@/lib/transactions";
import { Notice } from "@/components/finance/Notice";
import { NumberInput } from "@/components/finance/NumberInput";
import { TransactionDialog } from "@/components/finance/TransactionDialog";
import { TransactionFilters } from "@/components/finance/TransactionFilters";
import { TransactionTable } from "@/components/finance/TransactionTable";
import { DeleteImportedAccount, MergeAccount, RenameAccount } from "@/components/finance/ImportedAccountActions";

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
  const totalCash = visible.reduce((s, a) => s + (a.balance_eur ?? 0), 0);

  // A link to a chosen list opens at the list, not at the accounts above it.
  const list = useRef<HTMLDivElement>(null);
  const arrived = useRef(query.size > 0);
  const loading = accounts.isLoading || txs.isLoading; // the page has its full height after both
  useEffect(() => {
    if (!arrived.current || loading) return;
    arrived.current = false;
    list.current?.scrollIntoView({ block: "start" });
  }, [loading]);

  return (
    <Page title={t("accounts.title")} subtitle={t("accounts.subtitle")}>
      <div className="space-y-4">
        <Panel title={t("accounts.accounts")} description={visible.length ? t("accounts.totalAvailable", { amount: formatEur(totalCash) }) : undefined}>
          {accounts.isLoading ? <LoadingRows rows={3} /> : accounts.error ? <ErrorState error={accounts.error} onRetry={() => accounts.refetch()} /> : visible.length ? (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {visible.map((a) => <AccountCard key={a.id} account={a} others={visible} />)}
            </ul>
          ) : (
            // Banks: manual statement import only for now.
            <EmptyState icon={Landmark} title={t("accounts.noAccounts")} text={t("accounts.noAccountsTextImport")}
              action={<Button asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>} />
          )}
        </Panel>

        <TransferSuggestions />

        <div ref={list} className="scroll-mt-20">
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
      <TransactionDialog open={dialog.open} tx={dialog.tx} onOpenChange={(o) => setDialog((d) => ({ ...d, open: o }))}
        accounts={all} categories={categories.data?.items ?? []} account={filters.account} />
    </Page>
  );
};

/**
 * One account. Manual accounts and imported ones (statements, credit cards) get their balance typed in; an
 * imported account then follows its imported transactions from that balance on its date. A credit card shows
 * what is owed (its balance is negative), and any bank account can be marked as a credit card and back.
 */
function AccountCard({ account: a, others }: { account: Account; others: Account[] }) {
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [asOf, setAsOf] = useState(todayIso());
  const setBalance = useFinanceMutation("accounts.set_balance");
  const update = useFinanceMutation("accounts.update");
  const { toast } = useToast();
  const isCard = a.kind === "credit_card";
  const imported = a.balance_editable && a.kind !== "manual";
  const owed = isCard && a.balance !== null ? -a.balance : null;
  const amountErr = amountError(amount, { negative: true });
  const asOfErr = imported ? dateError(asOf, { max: todayIso() }) : undefined;
  const startEdit = () => {
    setAmount(a.balance === null ? "" : numText(isCard ? -a.balance : a.balance));
    setAsOf(todayIso());
    setEditing(true);
  };
  return (
    <li className="rounded-md border border-border bg-background/40 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 truncate font-semibold">
            {isCard && <CreditCard className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
            <span className="truncate">{displayName(a.name)}</span>
          </p>
          <p className="truncate text-xs text-muted-foreground">{displayName(a.platform)}{a.iban ? `, ${a.iban}` : ""}</p>
        </div>
        <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {isCard ? t("accounts.creditCard") : PROVIDER_LABEL[a.provider] ?? a.provider}
        </span>
      </div>
      {isCard ? (
        <>
          <p className="mt-3 text-xs text-muted-foreground">{t("accounts.owed")}</p>
          <p><Money value={owed} currency={a.balance_currency ?? a.currency} className="text-xl" /></p>
        </>
      ) : (
        <p className="mt-3"><Money value={a.balance} currency={a.balance_currency ?? a.currency} className="text-xl" /></p>
      )}
      <p className="mt-0.5 text-xs text-muted-foreground">
        {a.balance_as_of ? t("accounts.asOf", { date: formatDate(a.balance_as_of) }) : imported ? t("accounts.noBalanceImported") : t("accounts.noBalance")}
        {a.balance_currency && a.balance_currency !== "EUR" && a.balance_eur !== null ? `, ≈ ${formatEur(Math.abs(a.balance_eur))}` : ""}
      </p>
      {imported && a.anchor_date && <p className="text-[11px] text-muted-foreground">{t("accounts.followsImports", { date: formatDate(a.anchor_date) })}</p>}
      {a.balance_editable && (editing ? (
        <form className="mt-3 space-y-2" onSubmit={(e) => {
          e.preventDefault();
          if (amountErr || asOfErr) return;
          const n = parseNum(amount);
          setBalance.mutate({ id: a.id, amount: isCard ? -n : n, ...(imported ? { as_of: asOf } : {}) }, {
            onSuccess: () => { setEditing(false); toast({ title: t("accounts.balanceSaved") }); },
            onError: (err) => toast({ title: t("accounts.balanceNotSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <NumberInput aria-label={isCard ? t("accounts.owedFor", { name: displayName(a.name) }) : t("accounts.newBalance", { name: displayName(a.name) })}
            signed value={amount} {...invalidProps(`bal-${a.id}`, amountErr)} onChange={(e) => setAmount(e.target.value)} autoFocus />
          {amountErr && <p id={`bal-${a.id}-error`} className="text-xs text-destructive">{amountErr}</p>}
          {imported && (
            <label className="block space-y-1 text-xs text-muted-foreground">
              <span>{t("accounts.balanceOn")}</span>
              <Input type="date" min="1900-01-01" max={todayIso()} value={asOf} {...invalidProps(`asof-${a.id}`, asOfErr)} onChange={(e) => setAsOf(e.target.value)} />
            </label>
          )}
          {asOfErr && <p id={`asof-${a.id}-error`} className="text-xs text-destructive">{asOfErr}</p>}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={setBalance.isPending || !amount || !!amountErr || !!asOfErr}>{setBalance.isPending && <Loader2 className="animate-spin" />}{t("common.save")}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
          </div>
        </form>
      ) : (
        <Button variant="link" size="sm" className="tap-target mt-1 h-auto px-0" onClick={startEdit}>
          {isCard ? t("accounts.setOwed") : imported ? t("accounts.setBalance") : t("accounts.changeBalance")}
        </Button>
      ))}
      {imported && (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          <RenameAccount account={a} />
          <MergeAccount account={a} targets={others.filter((o) => o.id !== a.id && o.provider === "import" && o.currency === a.currency && (o.kind === "bank" || o.kind === "credit_card"))} />
          <DeleteImportedAccount id={a.id} name={`${displayName(a.platform)} · ${accountLabel(a)}`} />
        </div>
      )}
      {(a.kind === "bank" || isCard) && (
        <button type="button" className="tap-target mt-1 block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
          disabled={update.isPending}
          onClick={() => update.mutate({ id: a.id, kind: isCard ? "bank" : "credit_card" }, {
            onSuccess: () => toast({ title: isCard ? t("accounts.markedBank") : t("accounts.markedCard") }),
            onError: (err) => toast({ title: t("accounts.balanceNotSaved"), description: err.message, variant: "destructive" }),
          })}>
          {isCard ? t("accounts.markBank") : t("accounts.markCard")}
        </button>
      )}
    </li>
  );
}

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
