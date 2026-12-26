import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { ArrowLeftRight, CreditCard, Landmark, Loader2, Plus, Receipt, RotateCcw, Search, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import type { Account, Category, TransactionList, TransferCandidate } from "@/lib/finance-types";
import { formatDate, formatEur, formatRelative, PROVIDER_LABEL, todayIso } from "@/lib/format";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";
import { accountLabel, displayName } from "@/lib/seed-names";
import { amountError, dateError, invalidProps, numText, parseNum } from "@/lib/validate";
import { NumberInput } from "@/components/finance/NumberInput";
import { DeleteImportedAccount, MergeAccount, RenameAccount } from "@/components/finance/ImportedAccountActions";

const RANGES: { value: string; label: MessageKey }[] = [
  { value: "30", label: "accounts.days30" },
  { value: "90", label: "accounts.days90" },
  { value: "365", label: "accounts.year" },
];

const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const Accounts = () => {
  const accounts = useFinance<{ items: Account[] }>("accounts.list");
  const categories = useFinance<{ items: Category[] }>("categories.list");

  const [range, setRange] = useState("30");
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [direction, setDirection] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const PAGE = 100;

  const params = useMemo(() => ({
    from: daysAgo(Number(range)), to: todayIso(), account_id: accountId || undefined,
    category_id: categoryId || undefined, direction: direction || undefined, q: q.trim() || undefined,
    limit: PAGE, offset: page * PAGE,
  }), [range, accountId, categoryId, direction, q, page]);
  const txs = useFinance<TransactionList>("transactions.list", params, { placeholderData: (prev) => prev });
  // "Re-categorise these": everything in the chosen category (with the other filters) goes back to the assistant.
  const recategorize = useFinanceMutation<{ reset: number }>("transactions.recategorize");
  const { toast } = useToast();
  const canRecategorize = !!categoryId && categoryId !== "none" && (txs.data?.total ?? 0) > 0;

  const visible = (accounts.data?.items ?? []).filter((a) => !a.is_hidden);
  const totalCash = visible.reduce((s, a) => s + (a.balance_eur ?? 0), 0);

  return (
    <Page title={t("accounts.title")} subtitle={t("accounts.subtitle")}>
      <div className="space-y-4">
        <Panel title={t("accounts.accounts")} description={visible.length ? t("accounts.totalAvailable", { amount: formatEur(totalCash) }) : undefined}
          action={<AddExpenseDialog categories={categories.data?.items ?? []} />}>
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

        <Panel title={t("accounts.transactions")} bodyClassName="p-0">
          <div className="grid gap-2 border-b border-border p-4 sm:grid-cols-2 lg:grid-cols-6 sm:p-5">
            <div className="relative lg:col-span-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input aria-label={t("accounts.search")} placeholder={t("accounts.searchPlaceholder")} className="pl-9" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
            </div>
            <NativeSelect aria-label={t("accounts.period")} value={range} onChange={(e) => { setRange(e.target.value); setPage(0); }}>
              {RANGES.map((r) => <option key={r.value} value={r.value}>{t(r.label)}</option>)}
            </NativeSelect>
            <NativeSelect aria-label={t("accounts.account")} value={accountId} onChange={(e) => { setAccountId(e.target.value); setPage(0); }}>
              <option value="">{t("accounts.allAccounts")}</option>
              {(accounts.data?.items ?? []).map((a) => <option key={a.id} value={a.id}>{displayName(a.platform)}: {displayName(a.name)}</option>)}
            </NativeSelect>
            <NativeSelect aria-label={t("accounts.category")} value={categoryId} onChange={(e) => { setCategoryId(e.target.value); setPage(0); }}>
                <option value="">{t("accounts.allCategories")}</option>
                <option value="none">{t("accounts.noCategory")}</option>
                {(categories.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
              </NativeSelect>
              <NativeSelect aria-label={t("accounts.direction")} value={direction} onChange={(e) => { setDirection(e.target.value); setPage(0); }}>
                <option value="">{t("accounts.allMovements")}</option>
                <option value="out">{t("common.expenses")}</option>
                <option value="in">{t("common.income")}</option>
              </NativeSelect>
          </div>

          {txs.isLoading ? <div className="p-4"><LoadingRows rows={6} /></div> : txs.error ? <ErrorState error={txs.error} onRetry={() => txs.refetch()} /> : txs.data && txs.data.items.length ? (
            <>
              <div className="flex flex-wrap gap-x-6 gap-y-1 border-b border-border px-4 py-2.5 text-sm sm:px-5">
                <span className="text-muted-foreground">{t("accounts.txCount", { count: txs.data.total })}</span>
                <span>{t("common.income")} <Money value={txs.data.in_eur} className="text-success" /></span>
                <span>{t("common.expenses")} <Money value={txs.data.out_eur} /></span>
                {canRecategorize && (
                  <ConfirmAction
                    trigger={<Button size="sm" variant="ghost" className="-my-1 ml-auto h-7"><RotateCcw /> {t("accounts.recategorize")}</Button>}
                    title={t("accounts.recategorizeTitle", { count: txs.data.total })} description={t("accounts.recategorizeText")}
                    confirmLabel={t("accounts.recategorize")} pending={recategorize.isPending}
                    onConfirm={() => recategorize.mutate({ from: params.from, to: params.to, account_id: params.account_id, category_id: params.category_id, direction: params.direction, q: params.q }, {
                      onSuccess: (r) => { toast({ title: t("accounts.recategorized", { count: r.reset }) }); setCategoryId("none"); setPage(0); },
                      onError: (e) => toast({ title: t("plan.notSaved"), description: e.message, variant: "destructive" }),
                    })} />
                )}
              </div>
              <TransactionTable data={txs.data} categories={categories.data?.items ?? []} />
              {txs.data.total > PAGE && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm sm:px-5">
                  <span className="text-muted-foreground">{t("accounts.range", { from: page * PAGE + 1, to: Math.min((page + 1) * PAGE, txs.data.total), total: txs.data.total })}</span>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t("accounts.previous")}</Button>
                    <Button variant="outline" size="sm" disabled={(page + 1) * PAGE >= txs.data.total} onClick={() => setPage((p) => p + 1)}>{t("accounts.next")}</Button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <EmptyState icon={Receipt} title={t("accounts.noTx")} text={t("accounts.noTxText")}
              action={<Button asChild><Link to="/import?kind=transactions">{t("import.statementCta")}</Link></Button>} />
          )}
        </Panel>
      </div>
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

/** Under a linked transfer: the other account, and Unlink. */
function TransferNote({ tx }: { tx: TransactionList["items"][number] }) {
  const unlink = useFinanceMutation("transfers.unlink");
  const { toast } = useToast();
  if (!tx.transfer_peer_id) return null;
  return (
    <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <ArrowLeftRight className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{t(tx.amount < 0 ? "transfers.toAccount" : "transfers.fromAccount", { account: displayName(tx.transfer_account_name ?? "") })}</span>
      <button type="button" className="tap-target shrink-0 underline underline-offset-2 hover:text-foreground disabled:opacity-50" disabled={unlink.isPending}
        onClick={() => unlink.mutate({ id: tx.id }, {
          onSuccess: () => toast({ title: t("transfers.unlinked") }),
          onError: (e) => toast({ title: t("transfers.notSaved"), description: e.message, variant: "destructive" }),
        })}>{t("transfers.unlink")}</button>
    </p>
  );
}

function TransactionTable({ data, categories }: { data: TransactionList; categories: Category[] }) {
  const setCategory = useFinanceMutation<{ ok: boolean; applied_to: number }>("transactions.set_category");
  const { toast } = useToast();

  const change = (id: number, categoryId: string, label: string) => {
    setCategory.mutate({ id, category_id: categoryId || null }, {
      onSuccess: () => {
        if (!categoryId) return;
        const cat = categories.find((c) => String(c.id) === categoryId);
        toast({
          title: t("accounts.categorySet", { name: displayName(cat?.name) }),
          description: t("accounts.applyToAll", { category: displayName(cat?.name), label }),
          action: (
            <ToastAction altText={t("accounts.rememberRule")} onClick={() =>
              setCategory.mutate({ id, category_id: categoryId, create_rule: true }, {
                onSuccess: (r) => toast({ title: t("accounts.ruleSaved"), description: t("accounts.ruleApplied", { count: r.applied_to }) }),
                onError: (e) => toast({ title: t("accounts.ruleNotSaved"), description: e.message, variant: "destructive" }),
              })}>{t("accounts.remember")}</ToastAction>
          ),
        });
      },
      onError: (e) => toast({ title: t("accounts.categoryNotChanged"), description: e.message, variant: "destructive" }),
    });
  };

  const categorySelect = (tx: (typeof data.items)[number], label: string, className: string) => (
    <NativeSelect aria-label={t("accounts.categoryFor", { label })} className={cn(className, !tx.category_id && "text-muted-foreground")}
      value={tx.category_id ?? ""} onChange={(e) => change(tx.id, e.target.value, label)}>
      <option value="">{t("accounts.noCategory")}</option>
      {categories.filter((c) => !c.is_archived || c.id === tx.category_id).map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
    </NativeSelect>
  );

  return (
    <>
    {/* Phones: one card per transaction, so the amount is always on screen (no sideways scrolling). */}
    <ul className="divide-y divide-border/60 lg:hidden">
      {data.items.map((tx) => {
        const label = tx.counterparty || tx.description || t("accounts.noDescription");
        return (
          <li key={tx.id} className="space-y-2 px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{tx.counterparty || tx.description || "—"}</p>
                <p className="truncate text-xs text-muted-foreground">
                  <span className="stat-number">{formatDate(tx.booked_at)}</span>
                  {" · "}{tx.counterparty && tx.description ? `${tx.description}, ` : ""}{displayName(tx.account_name)}
                </p>
                {tx.is_pending && <span className="mt-1 inline-block rounded border border-warning/40 px-1 text-[10px] text-warning">{t("accounts.pending")}</span>}
              </div>
              <div className="shrink-0 text-right text-sm">
                <Money value={tx.amount} currency={tx.currency} className={tx.amount > 0 ? "text-success" : ""} sign />
                {tx.currency !== "EUR" && tx.amount_eur !== null && <p className="stat-number text-xs text-muted-foreground">{formatEur(tx.amount_eur)}</p>}
              </div>
            </div>
            {categorySelect(tx, label, "h-10 w-full")}
            {tx.category_source === "ai" && <p className="text-[11px] text-muted-foreground">{t("accounts.byAssistant")}</p>}
            <TransferNote tx={tx} />
          </li>
        );
      })}
    </ul>
    <div className="relative hidden overflow-x-auto modern-scrollbar lg:block">
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-border text-left text-muted-foreground">
            <th scope="col" className="px-4 py-2.5 font-medium sm:px-5">{t("accounts.date")}</th>
            <th scope="col" className="px-2 py-2.5 font-medium">{t("accounts.description")}</th>
            <th scope="col" className="px-2 py-2.5 font-medium">{t("accounts.category")}</th>
            <th scope="col" className="px-4 py-2.5 text-right font-medium sm:px-5">{t("accounts.amount")}</th>
          </tr>
        </thead>
        <tbody>
          {data.items.map((tx) => {
            const label = tx.counterparty || tx.description || t("accounts.noDescription");
            return (
              <tr key={tx.id} className="border-b border-border/60 last:border-0">
                <td className="whitespace-nowrap px-4 py-2.5 align-top text-muted-foreground sm:px-5">
                  <span className="stat-number">{formatDate(tx.booked_at)}</span>
                  {tx.is_pending && <span className="ml-1.5 rounded border border-warning/40 px-1 text-[10px] text-warning">{t("accounts.pending")}</span>}
                </td>
                <td className="max-w-[22rem] px-2 py-2.5 align-top">
                  <p className="truncate font-medium">{tx.counterparty || tx.description || "—"}</p>
                  <p className="truncate text-xs text-muted-foreground">{tx.counterparty && tx.description ? `${tx.description}, ` : ""}{displayName(tx.account_name)}</p>
                </td>
                <td className="px-2 py-2 align-top">
                  {categorySelect(tx, label, "h-9 w-48")}
                  {tx.category_source === "ai" && <p className="mt-0.5 text-[11px] text-muted-foreground">{t("accounts.byAssistant")}</p>}
                  <TransferNote tx={tx} />
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-right align-top sm:px-5">
                  <Money value={tx.amount} currency={tx.currency} className={tx.amount > 0 ? "text-success" : ""} sign />
                  {tx.currency !== "EUR" && tx.amount_eur !== null && <p className="stat-number text-xs text-muted-foreground">{formatEur(tx.amount_eur)}</p>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}

function AddExpenseDialog({ categories }: { categories: Category[] }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ amount: "", description: "", category_id: "", booked_at: todayIso(), kind: "expense" });
  const add = useFinanceMutation("transactions.add");
  const { toast } = useToast();
  const amount = parseNum(form.amount);
  const amountErr = amountError(form.amount, { positive: true });
  const dateErr = dateError(form.booked_at);
  const valid = form.description.trim() && amount > 0 && !amountErr && !dateErr;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm"><Plus /> {t("accounts.addManual")}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("accounts.manualTx")}</DialogTitle>
          <DialogDescription>{t("accounts.manualTxText")}</DialogDescription>
        </DialogHeader>
        <form id="add-tx" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          add.mutate({
            amount: form.kind === "expense" ? -amount : amount, description: form.description.trim(),
            category_id: form.category_id || null, booked_at: form.booked_at,
          }, {
            onSuccess: () => { toast({ title: t("accounts.txAdded") }); setOpen(false); setForm({ ...form, amount: "", description: "" }); },
            onError: (err) => toast({ title: t("accounts.txNotAdded"), description: err.message, variant: "destructive" }),
          });
        }}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field id="tx-kind" label={t("accounts.kind")}>
              <NativeSelect id="tx-kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                <option value="expense">{t("accounts.expense")}</option>
                <option value="income">{t("accounts.incomeOne")}</option>
              </NativeSelect>
            </Field>
            <Field id="tx-amount" label={t("accounts.amountEur")} required error={amountErr}>
              <NumberInput id="tx-amount" value={form.amount} {...invalidProps("tx-amount", amountErr)} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
            </Field>
          </div>
          <Field id="tx-desc" label={t("accounts.description")} required>
            <Input id="tx-desc" value={form.description} maxLength={300} onChange={(e) => setForm({ ...form, description: e.target.value })} required />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field id="tx-cat" label={t("accounts.category")}>
              <NativeSelect id="tx-cat" value={form.category_id} onChange={(e) => setForm({ ...form, category_id: e.target.value })}>
                <option value="">{t("accounts.noCategory")}</option>
                {categories.filter((c) => !c.is_archived && c.kind === (form.kind === "expense" ? "expense" : "income")).map((c) => <option key={c.id} value={c.id}>{displayName(c.name)}</option>)}
              </NativeSelect>
            </Field>
            <Field id="tx-date" label={t("accounts.date")} error={dateErr}>
              <Input id="tx-date" type="date" value={form.booked_at} min="1900-01-01" max={todayIso()} {...invalidProps("tx-date", dateErr)} onChange={(e) => setForm({ ...form, booked_at: e.target.value })} />
            </Field>
          </div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="add-tx" disabled={!valid || add.isPending}>{add.isPending && <Loader2 className="animate-spin" />}{t("accounts.addTx")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Accounts;
