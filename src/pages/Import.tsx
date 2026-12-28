import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { keepPreviousData } from "@tanstack/react-query";
import { AlertTriangle, Check, Combine, CreditCard, FileCheck2, FileUp, Landmark, Loader2, MoreHorizontal, PenLine, Pencil, Search, Trash2, Undo2, Upload } from "lucide-react";
import { AiNeededNotice } from "@/components/AiSettings";
import { DataSafetyLink } from "@/components/DataSafety";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import { DeleteImportedAccount, MergeAccount, RenameAccount } from "@/components/finance/ImportedAccountActions";
import { Notice } from "@/components/finance/Notice";
import { Pager } from "@/components/finance/Pager";
import { Field, Money, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { HowItWorks } from "@/components/HowItWorks";
import { ImportResult, ImportReview } from "@/components/import/ImportReview";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { t, type MessageKey } from "@/i18n";
import { useAiStatus } from "@/lib/ai-status";
import { finance, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { mergeTargets } from "@/lib/accounts";
import type { Account, CoverageAccount } from "@/lib/finance-types";
import { formatDate, formatMonthName, formatPeriod } from "@/lib/format";
import {
  accountCurrency, addPurchase, checkPositions, checkRows, chooseFiles, chooseKind, discardReview, getDraft, LAST_ACCOUNT_KEY, readFiles, setDraft,
  startImport, targetAccount, targetReady, useImportDraft, type NewAccount,
} from "@/lib/import-draft";
import { positionRows, statementRows, type Kind } from "@/lib/import-review";
import { accountLabel, displayName } from "@/lib/seed-names";
import { cn } from "@/lib/utils";

interface ImportedFile {
  id: number; kind: Kind; platform: string | null; file_name: string; rows: number; imported_at: string;
  period_from: string | null; period_to: string | null; account_id: number | null; account_name: string | null;
  /** What the file still holds: its transactions or lots, or the platform's positions while it is the latest. */
  added: number;
}
/** imports.overview: the Import page, grouped by where imports go. */
interface ImportOverviewData {
  accounts: { id: number; bank: string; name: string; kind: "bank" | "credit_card"; currency: string; balance: string | number | null;
    transactions: number; first_date: string | null; last_date: string | null; files: number }[];
  platforms: { id: number; platform: string; name: string; portfolio: boolean; positions: number; value_eur: string | number | null; imported_at: string | null }[];
  purchases: { platform: string; lots: number; last_bought: string | null; total_eur: string | number | null }[];
  history: ImportedFile[];
}

const KINDS: Kind[] = ["transactions", "holdings", "purchases"];
/**
 * Platforms whose statements, exports or screenshots people import (27.11.2026: there are no platform keys; KontoMate
 * never connects to a platform). The same name each time keeps one platform's positions together.
 */
const PLATFORMS = ["Binance", "Trading 212", "Interactive Brokers", "eToro", "Kraken", "Coinbase", "Bybit", "Revolut", "Tavex"];

/** Banks with a "how to download your statement" hint (the names also fill the bank suggestions). */
const BANKS: { id: string; name: string; tip: MessageKey }[] = [
  { id: "bulbank", name: "UniCredit Bulbank", tip: "import.bankTipGeneric" },
  { id: "dsk", name: "DSK Bank", tip: "import.bankTipDsk" },
  { id: "fibank", name: "Fibank", tip: "import.bankTipGeneric" },
  { id: "postbank", name: "Postbank", tip: "import.bankTipGeneric" },
  { id: "ubb", name: "UBB", tip: "import.bankTipGeneric" },
  { id: "raiffeisen", name: "Raiffeisen / KBC", tip: "import.bankTipGeneric" },
  { id: "revolut", name: "Revolut", tip: "import.bankTipRevolut" },
  { id: "wise", name: "Wise", tip: "import.bankTipWise" },
];
/** The download hint for a bank name (the account's bank, or the one typed for a new account). */
const bankTip = (name: string): MessageKey => {
  const n = name.toLowerCase();
  return BANKS.find((b) => n.includes(b.id) || n.includes(b.name.toLowerCase()))?.tip ?? "import.bankTipGeneric";
};

/** Brings a part of the page into view and moves the keyboard and screen reader there. */
function goTo(el: HTMLElement | null) {
  el?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  el?.focus({ preventScroll: true });
}

/**
 * Import: a bank statement, a platform's positions or invoices, from a PDF, CSV, Excel, XML or photo. The AI reads the
 * file → the user checks every row → save. What is under way lives in lib/import-draft.ts, so it survives leaving
 * the page; this is the form and what was imported before.
 */
const Import = () => {
  const [params] = useSearchParams();
  const draft = useImportDraft();
  const { kind, files, reading, review, saved, newAccount } = draft;
  // Statements go into an account the owner picks (27.11.2026), never into one named after the AI's guess of the
  // bank: an existing imported account, or a new one. The last one used is remembered on this device.
  const accountsQ = useFinance<{ items: Account[] }>("accounts.list");
  const accounts = (accountsQ.data?.items ?? []).filter((a) => a.provider === "import" && (a.kind === "bank" || a.kind === "credit_card"));
  const account = targetAccount(accounts);
  const refresh = useRefreshFinance();
  const flow = { accounts, refresh };
  const ai = useAiStatus();
  const input = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLDivElement>(null), reviewRef = useRef<HTMLDivElement>(null), resultRef = useRef<HTMLDivElement>(null);
  /** What to do once the user agrees to drop the open review. */
  const [ask, setAsk] = useState<(() => void) | null>(null);
  const orAsk = (then: () => void) => { if (getDraft().review?.rows.length) setAsk(() => then); else then(); };

  // A link can ask for a kind; an import under way goes on instead.
  const asked = KINDS.find((k) => k === params.get("kind")) ?? "transactions";
  useLayoutEffect(() => {
    const d = getDraft();
    if (!d.review && !d.reading && !d.files.length) chooseKind(asked);
  }, [asked]);
  // The result has been read when the page is left, unless it is still sorting.
  useEffect(() => () => { if (getDraft().saved?.sorting !== "running") setDraft({ saved: null }); }, []);
  const known = !accountsQ.data || accountsQ.isFetching || draft.account === "new" || !!account;
  useEffect(() => {
    if (known) return;
    // The first visit, or the account was deleted meanwhile: then rows under review never move to another one unasked.
    const last = accounts.find((a) => String(a.id) === localStorage.getItem(LAST_ACCOUNT_KEY)) ?? accounts[0];
    setDraft({ account: last && !getDraft().review ? String(last.id) : "new" });
  }, [known, accounts]);

  // Which rows the account has already, and which positions would go: again after every change.
  const compared = !review ? "" : JSON.stringify(review.kind === "holdings" ? [draft.platform, positionRows(review)]
    : review.kind === "transactions" ? [draft.account, review.amountsIn, statementRows(review, "").map(({ skip: _skip, ...r }) => r)] : "");
  useEffect(() => {
    if (!compared) return;
    const id = setTimeout(() => { checkRows({ accounts }).catch(() => {}); checkPositions().catch(() => {}); }, 400);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the accounts are a new list on every render
  }, [compared, !!account]);

  const shown = useRef({ review: !!review, saved: !!saved });
  useEffect(() => {
    if (review && !shown.current.review) goTo(reviewRef.current);
    if (saved && !shown.current.saved) goTo(resultRef.current);
    shown.current = { review: !!review, saved: !!saved };
  }, [review, saved]);

  /** While a file is read or saved, nothing else can take its place. */
  const busy = !!reading || draft.saving;
  /** From a row of the overview: the kind and where it goes are chosen, then the file is next. */
  const onImport = (k: Kind, target: string) => orAsk(() => { if (startImport(k, target)) goTo(formRef.current); });
  const setNew = (patch: Partial<NewAccount>) => setDraft({ newAccount: { ...newAccount, ...patch } });
  const need: MessageKey | null = ai.data && !ai.data.configured ? "import.needKey" : !files.length ? "import.needFile"
    : !targetReady(accounts) ? (kind === "transactions" ? "import.needAccount" : "import.needPlatform") : null;
  const fileLabel = !files.length ? t(kind === "purchases" ? "import.fileTypesMany" : "import.fileTypes")
    : files.length === 1 ? files[0].file.name : t("import.filesChosen", { count: files.length });

  return (
    <Page title={t("import.title")} subtitle={t("import.subtitle")}>
      <div className="space-y-4">
        <AiNeededNotice feature="import" />
        {saved && (
          <div ref={resultRef} tabIndex={-1} className="scroll-mt-20 outline-none">
            <ImportResult saved={saved} accounts={accounts} onClose={() => setDraft({ saved: null })} />
          </div>
        )}
        <div ref={formRef} tabIndex={-1} className="scroll-mt-20 outline-none">
        <Panel title={t("import.step1")}>
          <fieldset disabled={busy} className="min-w-0">
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
            <Field id="im-kind" label={t("import.contains")} hint={t(kind === "holdings" ? "import.kindHintHoldings" : kind === "purchases" ? "import.kindHintPurchases" : "import.kindHintTransactions")}>
              <NativeSelect id="im-kind" value={kind} onChange={(e) => { const k = e.target.value as Kind; orAsk(() => chooseKind(k)); }}>
                <option value="transactions">{t("import.transactions")}</option>
                <option value="holdings">{t("import.holdings")}</option>
                <option value="purchases">{t("import.purchases")}</option>
              </NativeSelect>
            </Field>
            {kind === "transactions" ? (
              <Field id="im-account" label={t("import.account")} hint={t("import.accountHint")}>
                <NativeSelect id="im-account" value={draft.account} onChange={(e) => setDraft({ account: e.target.value })}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {displayName(a.platform)} · {accountLabel(a)}{a.kind === "credit_card" && !accountLabel(a).startsWith(t("accounts.creditCard")) ? ` · ${t("accounts.creditCard")}` : ""} ({a.currency})
                    </option>
                  ))}
                  <option value="new">{t("import.accountNew")}</option>
                </NativeSelect>
              </Field>
            ) : (
              <Field id="im-platform" label={t("import.platform")} hint={kind === "holdings" ? t("import.platformHoldingsHint") : t("import.platformPurchasesHint")}>
                <Input id="im-platform" value={draft.platform} maxLength={80} list="im-platform-names" onChange={(e) => setDraft({ platform: e.target.value })} />
                <datalist id="im-platform-names">{PLATFORMS.map((n) => <option key={n} value={n} />)}</datalist>
              </Field>
            )}
            <div className="space-y-1.5">
              <span className="text-sm font-medium" id="im-file-label">{t("import.file")}</span>
              <input ref={input} type="file" className="hidden" accept=".pdf,.csv,.txt,.xlsx,.xls,.xml,image/*" multiple={kind === "purchases"}
                onChange={(e) => { const picked = Array.from(e.target.files ?? []); e.target.value = ""; void chooseFiles(picked); }} />
              <Button type="button" id="im-file" aria-labelledby="im-file-label im-file" variant="outline" className="w-full justify-start" disabled={draft.checking} onClick={() => orAsk(() => input.current?.click())}>
                {draft.checking ? <Loader2 className="animate-spin" /> : <FileUp />} <span className="truncate">{draft.checking ? t("import.checking") : fileLabel}</span>
              </Button>
              <DataSafetyLink />
            </div>
          </div>
          {kind === "holdings" && <p className="mt-3 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">{t("import.platformTip")}</p>}
          {kind === "transactions" && draft.account === "new" && (
            <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-border p-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field id="im-new-bank" label={t("import.newBank")}>
                <Input id="im-new-bank" value={newAccount.bank} maxLength={60} list="im-bank-names" placeholder="Postbank" onChange={(e) => setNew({ bank: e.target.value })} />
                <datalist id="im-bank-names">
                  {[...new Set([...accounts.map((a) => a.platform), ...BANKS.map((b) => b.name)])].map((b) => <option key={b} value={b} />)}
                </datalist>
              </Field>
              <Field id="im-new-name" label={t("import.newName")}>
                <Input id="im-new-name" value={newAccount.name} maxLength={80} placeholder={t("import.newNamePlaceholder")} onChange={(e) => setNew({ name: e.target.value })} />
              </Field>
              <Field id="im-new-kind" label={t("import.newType")}>
                <NativeSelect id="im-new-kind" value={newAccount.kind} onChange={(e) => setNew({ kind: e.target.value as NewAccount["kind"] })}>
                  <option value="bank">{t("import.typeBank")}</option>
                  <option value="credit_card">{t("accounts.creditCard")}</option>
                </NativeSelect>
              </Field>
              <Field id="im-new-cur" label={t("import.accountCurrency")}>
                <CurrencySelect id="im-new-cur" value={accountCurrency(accounts)} onChange={(e) => setNew({ currency: e.target.value })} />
              </Field>
              <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-4">{t("import.newAccountText")}</p>
            </div>
          )}
          {/* The bank is asked once (the account's own, or "Bank" of a new one); the download hint follows from it and
              stays folded, so importing into an account that exists is just: account, file, Read the file. */}
          {kind === "transactions" && (
            <div className="mt-4 space-y-2">
              <details className="group rounded-lg bg-secondary px-3 py-2 text-sm">
                <summary className="tap-target cursor-pointer font-medium marker:text-muted-foreground">{t("import.bankTipsLabel")}</summary>
                <p className="mt-2 text-muted-foreground">{t(bankTip(account?.platform ?? newAccount.bank))}</p>
              </details>
              <p className="text-xs text-muted-foreground">{t("import.overlapHint")}</p>
            </div>
          )}
          {draft.problem && <Notice tone="error" className="mt-4" title={draft.problem.title}>{draft.problem.text && <p>{draft.problem.text}</p>}</Notice>}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant={review ? "outline" : "default"} onClick={() => orAsk(() => void readFiles(flow))} disabled={!!need || draft.checking} aria-describedby="im-read-hint">
              {reading ? <Loader2 className="animate-spin" /> : <Upload />}{" "}
              {reading ? (reading.total > 1 ? t("import.readingFile", { done: reading.done + 1, total: reading.total }) : t("import.reading")) : t(review ? "import.readAgain" : "import.read")}
            </Button>
            {kind === "purchases" && !review && <Button variant="outline" onClick={addPurchase}><PenLine /> {t("import.byHand")}</Button>}
            <p id="im-read-hint" role="status" className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">{t(reading ? "import.readingHint" : need ?? "import.nothingSaved")}</p>
          </div>
          </fieldset>
        </Panel>
        </div>
        {review && <div ref={reviewRef} tabIndex={-1} className="scroll-mt-20 outline-none"><ImportReview flow={flow} onCancel={() => orAsk(discardReview)} /></div>}
        <ImportOverview accounts={accounts} all={accountsQ.data?.items ?? []} busy={busy} onImport={onImport} />
        <ImportHistory />
        <HowItWorks closable safetyLink={false} />
      </div>
      <AlertDialog open={!!ask} onOpenChange={(open) => { if (!open) setAsk(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("import.discardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("import.discardText")}{!!review?.sources.length && ` ${t("import.discardReread")}`}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("import.keepReview")}</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:brightness-110" onClick={() => ask?.()}>{t("import.discard")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  );
};

/** The months of an account in the last 12: filled when a statement (or a transaction) covers it. */
function MonthStrip({ account }: { account: CoverageAccount }) {
  const missing = account.months.filter((m) => !m.covered);
  return (
    <div className="space-y-1.5">
      <p className="label-mono text-muted-foreground">{t("importHub.statements")}</p>
      <ol className="flex flex-wrap gap-1.5" aria-label={t("statements.monthsFor", { account: displayName(account.account_name) })}>
        {account.months.map((m) => (
          <li key={m.period} title={`${formatPeriod(m.period)}: ${m.covered ? t("statements.covered") : t("statements.missing")}`}
            className={cn("flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium",
              m.covered ? "border-transparent bg-secondary text-foreground" : "border-destructive/50 bg-destructive/5 text-destructive")}>
            {m.covered ? <Check className="h-3 w-3 text-success" aria-hidden /> : <AlertTriangle className="h-3 w-3" aria-hidden />}
            <span aria-hidden>{formatMonthName(m.period).slice(0, 3)}</span>
            <span className="sr-only">{formatPeriod(m.period)}: {m.covered ? t("statements.covered") : t("statements.missing")}</span>
          </li>
        ))}
      </ol>
      {missing.length > 0 && (
        <p className="text-xs text-destructive">{t("statements.missingMonths", { months: missing.map((m) => formatPeriod(m.period)).join(", ") })}</p>
      )}
    </div>
  );
}

type OverviewAccount = ImportOverviewData["accounts"][number];

/** One imported bank account or card on the Import page. */
function AccountTile({ a, full, months, all, busy, onImport }: {
  a: OverviewAccount; full?: Account; months?: CoverageAccount; all: Account[]; busy: boolean; onImport: () => void;
}) {
  const [dialog, setDialog] = useState<"rename" | "merge" | "delete" | null>(null);
  const isCard = a.kind === "credit_card";
  const name = `${displayName(a.bank)} · ${accountLabel(a)}`;
  const balance = a.balance === null || a.balance === undefined ? null : Number(a.balance);
  const ahead = isCard && (balance ?? 0) > 0; // as on the Accounts page
  const Icon = isCard ? CreditCard : Landmark;
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <li className="flex flex-col gap-4 rounded-lg border border-border bg-background/40 p-4">
      <div className="flex items-start gap-3">
        <span className="icon-tile h-10 w-10 shrink-0 bg-secondary text-foreground"><Icon className="h-5 w-5" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <p className="break-words font-semibold leading-snug">{name}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {a.currency} · {Number(a.transactions) ? t("importHub.txFacts", { count: Number(a.transactions), date: formatDate(a.last_date) }) : t("importHub.noTx")}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="label-mono text-muted-foreground">{t(!isCard ? "importHub.balance" : ahead ? "accounts.paidAhead" : "accounts.owed")}</p>
          {balance === null
            ? <Link to="/accounts" className="tap-target text-sm underline underline-offset-2">{t("importHub.setBalance")}</Link>
            : <Money value={isCard ? Math.abs(balance) : balance} currency={a.currency} className="stat-number text-lg" />}
        </div>
      </div>
      {months && <MonthStrip account={months} />}
      <div className="mt-auto flex items-center gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" className="h-10 flex-1 sm:flex-none" disabled={busy} onClick={onImport}><FileUp /> {t("importHub.importStatement")}</Button>
        {/* modal={false}: no scroll lock, which made the page jump on iPhone while the menu opened and closed. */}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="ml-auto h-10 w-10" aria-label={t("importHub.moreFor", { name })}><MoreHorizontal /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {full && <DropdownMenuItem className="gap-2.5 py-2" onSelect={() => setDialog("rename")}><Pencil className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> {t("accounts.rename")}</DropdownMenuItem>}
            {full && <DropdownMenuItem className="gap-2.5 py-2" onSelect={() => setDialog("merge")}><Combine className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> {t("accounts.merge")}</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setDialog("delete")} className="gap-2.5 py-2 text-destructive focus:text-destructive"><Trash2 className="h-4 w-4 shrink-0" aria-hidden /> {t("importHub.delete")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {full && <RenameAccount account={full} open={dialog === "rename"} onOpenChange={close} />}
      {full && <MergeAccount account={full} targets={mergeTargets(full, all)} open={dialog === "merge"} onOpenChange={close} />}
      <DeleteImportedAccount id={a.id} name={name} open={dialog === "delete"} onOpenChange={close} />
    </li>
  );
}

/**
 * The Import page's overview (imports.overview), grouped by where imports go: bank accounts and cards (balance,
 * months with a statement), investment platforms (positions) and purchases (lots). Each row starts the next
 * import with its target chosen, and an imported account or platform can be deleted with all it holds.
 */
function ImportOverview({ accounts, all, busy, onImport }: { accounts: Account[]; all: Account[]; busy: boolean; onImport: (k: Kind, target: string) => void }) {
  const q = useFinance<ImportOverviewData>("imports.overview");
  const cov = useFinance<{ missing_total: number; items: CoverageAccount[] }>("imports.coverage");
  const d = q.data;
  if (!d || (!d.accounts.length && !d.platforms.length && !d.purchases.length)) return null;
  const missingTotal = cov.data?.missing_total ?? 0;
  return (
    <>
      {d.accounts.length > 0 && (
        <Panel title={t("importHub.accounts")} description={missingTotal ? t("statements.missingText", { count: missingTotal }) : t("importHub.accountsText")}>
          {/* One tile per account (two side by side from lg): who it is and what it holds at the top, which months
              have a statement, then one action, "Import statement", with Rename, Merge and Delete in the "⋯" menu. */}
          <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {d.accounts.map((a) => (
              <AccountTile key={a.id} a={a} full={accounts.find((x) => x.id === a.id)}
                months={cov.data?.items.find((x) => x.account_id === a.id)}
                all={all} busy={busy}
                onImport={() => onImport("transactions", String(a.id))} />
            ))}
          </ul>
        </Panel>
      )}
      {d.platforms.length > 0 && (
        <Panel title={t("importHub.platforms")} description={t("importHub.platformsText")}>
          <ul className="divide-y divide-border">
            {d.platforms.map((pl) => (
              <li key={pl.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 break-words font-semibold">{displayName(pl.platform)}{pl.portfolio ? "" : ` · ${displayName(pl.name)}`}</p>
                    <p className="text-xs text-muted-foreground">{t("importHub.positionsFacts", { count: Number(pl.positions), date: formatDate(pl.imported_at) })}</p>
                  </div>
                  <Money value={pl.value_eur} className="shrink-0 text-lg" />
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-x-4">
                  {pl.portfolio && <Button size="sm" variant="outline" className="w-full sm:w-auto" disabled={busy} onClick={() => onImport("holdings", pl.platform)}><FileUp /> {t("importHub.updatePositions")}</Button>}
                  <div className="flex items-center"><DeleteImportedAccount id={pl.id} name={displayName(pl.platform)} /></div>
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {d.purchases.length > 0 && (
        <Panel title={t("importHub.purchases")} description={t("importHub.purchasesText")}>
          <ul className="divide-y divide-border">
            {d.purchases.map((pu) => (
              <li key={pu.platform} className="space-y-3 py-4 first:pt-0 last:pb-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 break-words font-semibold">{displayName(pu.platform)}</p>
                    <p className="text-xs text-muted-foreground">{t("importHub.lotsFacts", { count: Number(pu.lots), date: formatDate(pu.last_bought) })}</p>
                  </div>
                  <Money value={pu.total_eur} className="shrink-0 text-lg" />
                </div>
                <Button size="sm" variant="outline" className="w-full sm:w-auto" disabled={busy} onClick={() => onImport("purchases", pu.platform)}><FileUp /> {t("importHub.importInvoices")}</Button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </>
  );
}

/** The files imported before (newest first), each with what it added and Undo import. */
interface ImportFilesPage { items: ImportedFile[]; total: number; page: number; pages: number }

/** Imported files with a type filter and a search (file, platform, account), 10 a page (imports.files). */
function ImportHistory() {
  const [kind, setKind] = useState<Kind | "">("");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  // Search after a short pause in typing; any filter change starts again from page 1.
  useEffect(() => { const id = setTimeout(() => { setQ(text.trim()); setPage(1); }, 300); return () => clearTimeout(id); }, [text]);
  const res = useFinance<ImportFilesPage>("imports.files", { kind, q, page }, { placeholderData: keepPreviousData });
  const d = res.data;
  const filtered = kind !== "" || q !== "";
  // A page emptied by an undo moves back one.
  useEffect(() => { if (d && page > d.pages) setPage(d.pages); }, [d, page]);
  if (!d || (!filtered && d.total === 0)) return null;
  const kindLabel: Record<Kind, string> = { holdings: t("import.holdings"), transactions: t("import.transactions"), purchases: t("import.purchases") };
  return (
    <Panel title={t("importHub.history")} description={t("importHub.historyText")} flush>
      <div className="grid grid-cols-1 gap-2 border-b border-border px-4 pb-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" value={text} maxLength={100} onChange={(e) => setText(e.target.value)} className="h-10 pl-9"
            placeholder={t("importHub.filesSearch")} aria-label={t("importHub.filesSearch")} />
        </div>
        <NativeSelect aria-label={t("importHub.filesKind")} className="h-10" value={kind} onChange={(e) => { setKind(e.target.value as Kind | ""); setPage(1); }}>
          <option value="">{t("importHub.filesAllKinds")}</option>
          <option value="transactions">{t("import.transactions")}</option>
          <option value="holdings">{t("import.holdings")}</option>
          <option value="purchases">{t("import.purchases")}</option>
        </NativeSelect>
      </div>
      {d.items.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("importHub.filesNone")}</p>
      ) : (
        <ul className={cn("divide-y divide-border", res.isPlaceholderData && "opacity-60")}>
          {d.items.map((f) => (
            <li key={f.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
              <FileCheck2 className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={f.file_name}>{f.file_name}</p>
                <p className="text-xs text-muted-foreground">
                  {[formatDate(f.imported_at), kindLabel[f.kind] ?? f.kind, f.account_name ? displayName(f.account_name) : f.platform ? displayName(f.platform) : "",
                    f.period_from && f.period_to ? `${formatDate(f.period_from)} – ${formatDate(f.period_to)}` : "",
                    t("importHub.fileAdded", { count: Number(f.added) })].filter(Boolean).join(" · ")}
                </p>
              </div>
              <UndoImport file={f} />
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3">
        <p className="pt-3 text-xs text-muted-foreground" aria-live="polite">{t("importHub.filesCount", { count: d.total })}</p>
        <Pager page={d.page} pages={d.pages} onPage={setPage} className="flex items-center gap-3 pt-3" />
      </div>
    </Panel>
  );
}

/** Undo one import (imports.undo): the dialog first shows what that file added, then removes exactly that. */
function UndoImport({ file: f }: { file: ImportedFile }) {
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState<{ transactions: number; purchases: number; positions: number } | null>(null);
  const undo = useFinanceMutation<{ transactions: number; purchases: number; positions: number; account_removed: boolean }>("imports.undo");
  const { toast } = useToast();
  useEffect(() => {
    if (!open) return;
    setCounts(null);
    let live = true;
    finance<{ transactions: number; purchases: number; positions: number }>("imports.undo", { id: f.id, dry_run: true })
      .then((r) => { if (live) setCounts(r); })
      .catch((err) => { if (live) { setOpen(false); toast({ title: t("importHub.notDone"), description: err instanceof Error ? err.message : "", variant: "destructive" }); } });
    return () => { live = false; };
  }, [open, f.id, toast]);
  const what = !counts ? t("importHub.counting")
    : f.kind === "transactions" && counts.transactions ? t("importHub.undoTx", { count: counts.transactions })
    : f.kind === "purchases" && counts.purchases ? t("importHub.undoLots", { count: counts.purchases })
    : f.kind === "holdings" && counts.positions ? t("importHub.undoPositions", { count: counts.positions })
    : t("importHub.undoNothing");
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="ghost" size="sm"><Undo2 /> {t("importHub.undo")}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("importHub.undoTitle", { name: f.file_name })}</DialogTitle>
          <DialogDescription>{t("importHub.undoText")}</DialogDescription>
        </DialogHeader>
        <p className="text-sm" role="status">{what}</p>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="destructive" disabled={!counts || undo.isPending} onClick={() => undo.mutate({ id: f.id }, {
            onSuccess: (r) => {
              setOpen(false);
              toast({ title: t("importHub.undone", { count: r.transactions + r.purchases + r.positions }),
                description: r.account_removed ? t("importHub.accountRemoved") : undefined });
            },
            onError: (err) => toast({ title: t("importHub.notDone"), description: err.message, variant: "destructive" }),
          })}>{undo.isPending && <Loader2 className="animate-spin" />}{t("importHub.undo")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Import;
