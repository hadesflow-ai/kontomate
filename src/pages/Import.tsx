import { useEffect, useRef, useState } from "react";
import { fileSizeIssue, MAX_CSV_ROWS, MAX_PDF_PAGES } from "@/lib/import-size";
import { asImportable, SpreadsheetError } from "@/lib/spreadsheet";
import { Link, useSearchParams } from "react-router";
import { keepPreviousData } from "@tanstack/react-query";
import { Pager } from "@/components/finance/Pager";
import { HowItWorks } from "@/components/HowItWorks";
import { AiNeededNotice } from "@/components/AiSettings";
import { withAiLimit } from "@/lib/ai-limit";
import { DataSafetyLink } from "@/components/DataSafety";
import { AlertTriangle, Check, CheckCircle2, Combine, Search, CreditCard, FileCheck2, FileUp, Landmark, Loader2, MoreHorizontal, PenLine, Pencil, Plus, Trash2, Undo2, Upload } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { apiPost, finance, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { config } from "@/lib/config";
import { useAuth } from "@/contexts/AuthContext";
import { ASSET_CLASS_LABEL, formatDate, formatMoney, formatMonthName, formatPeriod } from "@/lib/format";
import { Field, Money, NativeSelect, Page, Panel, Stat } from "@/components/finance/ui";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DeleteImportedAccount, MergeAccount, RenameAccount } from "@/components/finance/ImportedAccountActions";
import { cn } from "@/lib/utils";
import { bytesToBase64, imageToJpegBase64 } from "@/lib/image";
import { getLanguage, t, tMaybe, type MessageKey } from "@/i18n";
import { accountLabel, displayName } from "@/lib/seed-names";
import type { Account, CoverageAccount } from "@/lib/finance-types";
import { amountError, dateError, parseNum, quantityError, typedNumber, typedText, type NumberKind, type Typed } from "@/lib/validate";
import { NumberInput } from "@/components/finance/NumberInput";

type Kind = "transactions" | "holdings" | "purchases";
/** `skip` (an unticked row) and `exists` (the account has it already) are review-only state, stripped before saving. */
interface TxRow { date: string; amount: Typed; description: string; counterparty?: string | null; currency?: string | null; skip?: boolean; exists?: boolean }
interface HoldingRow { symbol: string; name: string; asset_class: string; quantity: Typed; avg_cost?: Typed; price?: Typed; currency: string }
interface PurchaseRow { date: string; symbol: string; name?: string | null; asset_class?: string | null; quantity: Typed; ref?: string | null; line?: number | null; unit_price?: number | null; total: Typed; currency: string; file?: string; sha?: string }
type Row = TxRow | HoldingRow | PurchaseRow;

// The cells of a row that can't be saved (INPUT-CHECKS): a real date 1900-2100, quantity > 0, prices and
// totals not negative, everything within 1e12. The server checks the same (row_invalid / purchase_row_invalid).
type RowErrors = Partial<Record<"date" | "amount" | "quantity" | "avg_cost" | "price" | "total", string>>;
const req = <T extends Typed>(v: T) => (typedNumber(v) === null ? "?" : v);
function rowErrors(kind: Kind, row: Row): RowErrors {
  if (kind === "transactions") {
    const r = row as TxRow;
    return { date: dateError(r.date || "?"), amount: amountError(req(r.amount), { negative: true }) };
  }
  if (kind === "purchases") {
    const r = row as PurchaseRow;
    return { date: dateError(r.date || "?"), quantity: quantityError(req(r.quantity)), total: amountError(r.total) };
  }
  const r = row as HoldingRow;
  return { quantity: quantityError(req(r.quantity)), avg_cost: amountError(r.avg_cost, { kind: "quantity" }), price: amountError(r.price, { kind: "quantity" }) };
}
/** aria for a cell with a bad value (it also gets a red border); the message is the line above the Save button. */
const cell = (err: string | undefined) => ({ "aria-invalid": !!err, "aria-describedby": err ? "import-row-error" : undefined });
interface Extracted { platform?: string | null; currency?: string | null; iban?: string | null; rows: Row[]; notes?: string | null }
/** A new account for a bank statement: the bank, the owner's name for the account, its type and currency. */
interface NewAccount { bank: string; name: string; kind: "bank" | "credit_card"; currency: string }
const LAST_ACCOUNT_KEY = "kontomate-import-account";
const normIban = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, "").toUpperCase();
/** The stored form of an IBAN (api.short_iban): country and last 4 characters, "BG…5501". */
const shortIban = (v: string | null | undefined) => { const x = normIban(v); return x.includes("…") || x.length < 6 ? x : `${x.slice(0, 2)}…${x.slice(-4)}`; };
interface PurchasesSaved { added: number; skipped: number; months: { name: string; period: string }[] }
/** A file that was read, by the SHA-256 of its bytes: sent with the save so it can never be imported twice. */
interface Source { sha256: string; name: string; rows: number }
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

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const KINDS: Kind[] = ["holdings", "transactions", "purchases"];
const today = () => new Date().toISOString().slice(0, 10);
/** A blank purchase row: one gram of gold bought today, in EUR. */
const blankPurchase = (): PurchaseRow => ({ date: today(), symbol: "XAU", name: null, asset_class: "gold", quantity: 1, ref: null, total: null, currency: "EUR" });
const DEFAULT_PLATFORM: Record<Kind, string> = { holdings: "Revolut", transactions: "Revolut", purchases: "Tavex" };
/**
 * Platforms whose statements, exports or screenshots people import (27.11.2026: there are no platform keys; KontoMate
 * never connects to a platform). The same name each time keeps one platform's positions together.
 */
const PLATFORMS = ["Binance", "Trading 212", "Interactive Brokers", "eToro", "Kraken", "Coinbase", "Bybit", "Revolut", "Tavex"];

const MAX_BYTES = 8 * 1024 * 1024;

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

/**
 * Import: statements / screenshots from platforms without an API (Revolut stocks & crypto,
 * a bank's PDF, a Tavex invoice…). AI reads the file → the user reviews every row → save.
 */
const Import = () => {
  const [params] = useSearchParams();
  const initialKind = KINDS.find((k) => k === params.get("kind")) ?? "holdings";
  const [kind, setKind] = useState<Kind>(initialKind);
  const [platform, setPlatform] = useState(DEFAULT_PLATFORM[initialKind]);
  const [files, setFiles] = useState<{ file: File; sha256: string }[]>([]);
  const [checking, setChecking] = useState(false);
  const [sources, setSources] = useState<Source[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<Extracted | null>(null);
  const [currency, setCurrency] = useState("EUR");
  // Bank statements go into an account the owner picks (27.11.2026), never into one named after the AI's guess of
  // the bank: an existing imported account, or a new one (bank, name, type, currency). The last one used is
  // remembered on this device.
  const accountsQ = useFinance<{ items: Account[] }>("accounts.list");
  const importAccounts = (accountsQ.data?.items ?? []).filter((a) => a.provider === "import" && (a.kind === "bank" || a.kind === "credit_card"));
  const [accountChoice, setAccountChoice] = useState<string>("");
  const [newAccount, setNewAccount] = useState<NewAccount>({ bank: "", name: "", kind: "bank", currency: "EUR" });
  const [statementCurrency, setStatementCurrency] = useState<string | null>(null);
  /** The balance at the end of the statement (a card: what is owed, as a positive number); optional. */
  const [closing, setClosing] = useState("");
  const flowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Also when the chosen account was just deleted or undone away.
    if (!accountsQ.data || accountChoice === "new" || importAccounts.some((a) => String(a.id) === accountChoice)) return;
    const last = localStorage.getItem(LAST_ACCOUNT_KEY);
    setAccountChoice(last && importAccounts.some((a) => String(a.id) === last) ? last : importAccounts[0] ? String(importAccounts[0].id) : "new");
  }, [accountsQ.data, accountChoice, importAccounts]);
  const chosenAccount = importAccounts.find((a) => String(a.id) === accountChoice);
  const targetIsCard = accountChoice === "new" ? newAccount.kind === "credit_card" : chosenAccount?.kind === "credit_card";
  const accountReady = accountChoice === "new" ? !!newAccount.bank.trim() && !!newAccount.name.trim() && /^[A-Z]{3}$/.test(newAccount.currency) : !!chosenAccount;
  /** What the AI is told the statement is from (only a hint for reading it). */
  const statementSource = kind === "transactions" ? (chosenAccount?.platform ?? newAccount.bank.trim()) : platform;
  const input = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  const refresh = useRefreshFinance();
  const { user } = useAuth();

  const readFile = async (file: File) => {
    // Photos (incl. HEIC from iPhones) are re-encoded to JPEG; PDFs/CSVs go as they are.
    const isImage = file.type.startsWith("image/");
    const mime = isImage ? "image/jpeg" : file.type || (file.name.endsWith(".csv") ? "text/csv" : "application/octet-stream");
    const data = isImage ? (await imageToJpegBase64(file, 2200)).data : await bytesToBase64(file);
    return withAiLimit(() => apiPost<Extracted>(config.routes.importExtract, {
      kind, platform: statementSource, language: getLanguage(), file: { name: file.name, mime, data },
    }, 180_000));
  };

  const choose = async (picked: File[]) => {
    setResult(null);
    setFiles([]);
    if (!picked.length) return;
    setChecking(true);
    try {
      const hashed = await Promise.all(picked.map(async (file) => ({ file, sha256: await sha256Hex(file) })));
      const unique = hashed.filter((f, i) => hashed.findIndex((g) => g.sha256 === f.sha256) === i);
      if (unique.length < hashed.length) toast({ title: t("import.sameFileTwice") });
      const known = await finance<{ items: { sha256: string; file_name: string; imported_at: string }[] }>("imports.check", { hashes: unique.map((f) => f.sha256) });
      if (known.items.length) {
        const list = known.items.map((k) => t("import.importedOn", { name: k.file_name, date: formatDate(k.imported_at) })).join(", ");
        toast({ title: t("import.alreadyImported", { count: known.items.length }), description: list, variant: "destructive" });
      }
      setFiles(unique.filter((f) => !known.items.some((k) => k.sha256 === f.sha256)));
    } catch (error) {
      toast({ title: t("import.readFailed"), description: error instanceof Error ? error.message : "", variant: "destructive" });
    } finally {
      setChecking(false);
      if (input.current) input.current.value = "";
    }
  };

  const extract = async () => {
    if (!files.length) return;
    if (files.some(({ file: f }) => f.size > MAX_BYTES)) { toast({ title: t("import.tooLarge"), description: t("import.upTo"), variant: "destructive" }); return; }
    // Excel and XML become CSV text first (src/lib/spreadsheet.ts); the duplicate check keeps the original's hash.
    const ready = new Map<string, File>();
    for (const { file: f, sha256 } of files) {
      try { ready.set(sha256, await asImportable(f)); }
      catch (e) {
        const code = e instanceof SpreadsheetError ? e.message : "bad_xlsx";
        toast({ title: t("import.readFailed"), description: `${f.name}: ${t(code === "old_xls" ? "import.oldXls" : code === "empty" ? "import.sheetEmpty" : "import.sheetUnreadable")}`, variant: "destructive" });
        return;
      }
    }
    // One file = about a month (src/lib/import-size.ts): say so before anything is sent or counted.
    for (const { file: f, sha256 } of files) {
      const issue = await fileSizeIssue(ready.get(sha256) ?? f);
      if (issue) { toast({ title: t("import.tooLong", { name: f.name }), description: t(issue === "pages" ? "import.tooManyPages" : "import.tooManyRows", { max: issue === "pages" ? MAX_PDF_PAGES : MAX_CSV_ROWS }), variant: "destructive" }); return; }
    }
    setBusy(true);
    setResult(null);
    const rows: Row[] = [];
    const read: Source[] = [];
    const notes: string[] = [];
    let failed = 0;
    let lastError = "";
    let target = accountChoice;
    // One AI call per file, one after another, so a bad file does not lose the others.
    for (const [i, { file, sha256 }] of files.entries()) {
      setProgress({ done: i, total: files.length });
      try {
        const res = await readFile(ready.get(sha256) ?? file);
        rows.push(...(res.rows ?? []).map((r) => (kind === "purchases" ? { ...r, file: file.name, sha: sha256 } : r)));
        read.push({ sha256, name: file.name, rows: res.rows?.length ?? 0 });
        if (res.notes) notes.push(res.notes);
        if (kind === "holdings" && res.platform) setPlatform(res.platform);
        if (res.currency) setCurrency(res.currency);
        if (kind === "transactions") {
          // The account stays the owner's choice; the statement only helps: its IBAN picks the matching account,
          // and a new account takes the statement's bank and currency when they are still empty.
          const match = res.iban ? importAccounts.find((a) => a.iban && shortIban(a.iban) === shortIban(res.iban)) : undefined;
          if (match) { target = String(match.id); setAccountChoice(target); }
          if (!match && accountChoice === "new") {
            setNewAccount((n) => ({ ...n, bank: n.bank || (res.platform ?? "").slice(0, 60), currency: res.currency && /^[A-Z]{3}$/.test(res.currency) ? res.currency : n.currency }));
          }
          setStatementCurrency(res.currency ?? null);
        }
      } catch (error) {
        failed += 1;
        lastError = error instanceof Error ? error.message : "";
      }
    }
    setProgress(null);
    setBusy(false);
    if (failed === files.length) { toast({ title: t("import.readFailed"), description: lastError, variant: "destructive" }); return; }
    if (failed) toast({ title: t("import.someFailed", { count: failed }), description: lastError, variant: "destructive" });
    if (!rows.length) toast({ title: t("import.noRows"), description: notes[0] || t("import.noRowsText") });
    // Rows the chosen account already has are shown greyed out and unticked, so nothing counts twice. If the check
    // fails, the save still adds only what is new.
    if (kind === "transactions" && target && target !== "new" && rows.length) {
      try {
        const chk = await finance<{ existing: number[] }>("transactions.import_check", { account_id: Number(target), rows });
        for (const i of chk.existing) if (rows[i]) rows[i] = { ...(rows[i] as TxRow), skip: true, exists: true };
      } catch { /* shown as new; the import itself skips them */ }
    }
    setSources(read);
    setResult({ rows, notes: notes.length === 1 ? notes[0] : null });
  };

  /** Rows that will be saved: in the transactions review, the ones still ticked. */
  const closingErr = closing.trim() ? amountError(closing, { negative: !targetIsCard }) : undefined;
  const savable = kind === "transactions" ? ((result?.rows as TxRow[] | undefined) ?? []).filter((r) => !r.skip).length : result?.rows.length ?? 0;

  /** The files behind the rows still in the review (a file whose rows were all removed is not recorded). */
  const savedSources = (): Source[] => {
    if (kind !== "purchases") return sources.slice(0, 1).map((s) => ({ ...s, rows: savable }));
    return sources
      .map((s) => ({ ...s, rows: (result?.rows as PurchaseRow[]).filter((r) => r.sha === s.sha256).length }))
      .filter((s) => s.rows > 0);
  };

  /**
   * Categorise the new rows now (27.11.2026), not at the next Hourly Jobs run: /api/categorize applies the saved rules
   * and lets the AI do up to 60 rows per call; it is called again while rows remain and each call categorised some.
   * Runs in the background after the save; if it fails, Hourly Jobs still categorises the rows later.
   */
  const categorizeNow = async () => {
    toast({ title: t("import.categorizing") });
    let total = 0;
    try {
      for (let i = 0; i < 40; i++) {
        const r = await withAiLimit(() => apiPost<{ updated?: number; remaining?: number }>(config.routes.categorize, {}, 120_000));
        const updated = Number(r.updated) || 0;
        total += updated;
        refresh();
        if (!(Number(r.remaining) > 0) || updated === 0) break;
      }
      toast({ title: total ? t("import.categorized", { count: total }) : t("import.categorizedNone") });
    } catch {
      toast({ title: t("import.categorizeLater") });
    }
  };

  const save = async () => {
    if (!result?.rows.length || !savable || closingErr || errors.some((e) => Object.values(e).some(Boolean))) return;
    setSaving(true);
    try {
      if (kind === "transactions") {
        const rows = (result.rows as TxRow[]).filter((x) => !x.skip).map(({ skip: _skip, exists: _exists, ...x }) => ({ ...x, amount: typedNumber(x.amount) }));
        const closingAmount = closing.trim() ? parseNum(closing) : null;
        const target = accountChoice === "new"
          ? { new_account: { ...newAccount, bank: newAccount.bank.trim(), name: newAccount.name.trim() } }
          : { account_id: Number(accountChoice) };
        const r = await finance<{ inserted: number; skipped?: number; account_id: number }>("transactions.import", {
          ...target, rows, files: savedSources(),
          ...(closingAmount !== null && { closing_balance: { amount: targetIsCard ? -Math.abs(closingAmount) : closingAmount } }) });
        setClosing("");
        localStorage.setItem(LAST_ACCOUNT_KEY, String(r.account_id));
        setAccountChoice(String(r.account_id));
        setNewAccount({ bank: "", name: "", kind: "bank", currency: "EUR" });
        setStatementCurrency(null);
        toast({ title: t("import.importedTx", { count: r.inserted }), description: r.skipped ? t("import.importedSkipped", { count: r.skipped }) : undefined });
        if (r.inserted > 0) void categorizeNow();
      } else if (kind === "purchases") {
        // Each lot says which file it came from, so undoing that file's import removes exactly its lots.
        const rows = (result.rows as PurchaseRow[]).map(({ file: _file, sha, ...r }) => ({ ...r, quantity: typedNumber(r.quantity, "quantity"), total: typedNumber(r.total), file_sha256: sha }));
        const r = await finance<PurchasesSaved>("portfolio.record_purchases", { platform, rows, files: savedSources() });
        const months = r.months.map((m) => `${m.name} (${formatPeriod(m.period)})`).join(", ");
        toast({
          title: t("import.importedPurchases", { count: r.added }),
          description: [r.skipped ? t("import.purchasesSkipped", { count: r.skipped }) : "", months ? t("import.monthsMarked", { months }) : ""].filter(Boolean).join(" ") || undefined,
        });
      } else {
        const holdingRows = (result.rows as HoldingRow[]).map((r) => ({ ...r, quantity: typedNumber(r.quantity, "quantity"),
          avg_cost: typedNumber(r.avg_cost, "quantity"), price: typedNumber(r.price, "quantity") }));
        const r = await finance<{ imported: number }>("portfolio.import_holdings", { platform, rows: holdingRows, files: savedSources() });
        toast({ title: t("import.importedHoldings", { count: r.imported }), description: t("import.replaced", { platform }) });
      }
      setResult(null);
      setFiles([]);
      setSources([]);
      if (input.current) input.current.value = "";
      refresh();
    } catch (error) {
      toast({ title: t("import.notSaved"), description: error instanceof Error ? error.message : "", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const updateRow = (i: number, patch: Partial<TxRow & HoldingRow & PurchaseRow>) =>
    setResult((r) => r && { ...r, rows: r.rows.map((row, j) => (j === i ? { ...row, ...patch } : row)) });
  const removeRow = (i: number) => setResult((r) => r && { ...r, rows: r.rows.filter((_, j) => j !== i) });
  const errors = (result?.rows ?? []).map((r) => ((r as TxRow).skip ? {} : rowErrors(kind, r)));
  const firstBad = errors.findIndex((e) => Object.values(e).some(Boolean));
  const badText = firstBad < 0 ? undefined
    : `${tMaybe("error.row_invalid", { param: String(firstBad + 1) }) ?? ""} ${Object.values(errors[firstBad]).find(Boolean) ?? ""}`.trim();
  const addPurchaseRow = () => setResult((r) => {
    const last = (r?.rows.at(-1) as PurchaseRow | undefined);
    const row = { ...blankPurchase(), ...(last && { symbol: last.symbol, asset_class: last.asset_class, currency: last.currency }) };
    return { ...(r ?? {}), rows: [...(r?.rows ?? []), row] };
  });
  const chooseKind = (k: Kind) => {
    if (platform === DEFAULT_PLATFORM[kind]) setPlatform(DEFAULT_PLATFORM[k]);
    setKind(k);
    setResult(null);
    if (k !== "purchases" && files.length > 1) setFiles(files.slice(0, 1));
    setSources([]);
  };
  /** From a row of the overview: the kind and where it goes are chosen, then the file is next. */
  const startImport = (k: Kind, target?: string) => {
    chooseKind(k);
    setFiles([]);
    if (k === "transactions") setAccountChoice(target ?? "new");
    else if (target) setPlatform(target);
    requestAnimationFrame(() => flowRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const fileLabel = !files.length ? (kind === "purchases" ? t("import.fileTypesMany") : t("import.fileTypes"))
    : files.length === 1 ? files[0].file.name : t("import.filesChosen", { count: files.length });

  return (
    <Page title={t("import.title")} subtitle={t("import.subtitle")}
      right={<Button variant="outline" onClick={() => startImport(kind)}><Plus /> {t("importHub.add")}</Button>}>
      <div className="space-y-4">
        <HowItWorks closable safetyLink={false} />
        <AiNeededNotice feature="import" />
        <ImportOverview accounts={importAccounts} onImport={startImport} />
        <div ref={flowRef} className="scroll-mt-20">
        <Panel title={t("import.step1")}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field id="im-kind" label={t("import.contains")} hint={t(kind === "holdings" ? "import.kindHintHoldings" : kind === "purchases" ? "import.kindHintPurchases" : "import.kindHintTransactions")}>
              <NativeSelect id="im-kind" value={kind} onChange={(e) => chooseKind(e.target.value as Kind)}>
                <option value="holdings">{t("import.holdings")}</option>
                <option value="transactions">{t("import.transactions")}</option>
                <option value="purchases">{t("import.purchases")}</option>
              </NativeSelect>
            </Field>
            {kind === "transactions" ? (
              <Field id="im-account" label={t("import.account")} hint={t("import.accountHint")}>
                <NativeSelect id="im-account" value={accountChoice} onChange={(e) => setAccountChoice(e.target.value)}>
                  {importAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {displayName(a.platform)} · {accountLabel(a)}{a.kind === "credit_card" ? ` · ${t("accounts.creditCard")}` : ""} ({a.currency})
                    </option>
                  ))}
                  <option value="new">{t("import.accountNew")}</option>
                </NativeSelect>
              </Field>
            ) : (
              <Field id="im-platform" label={t("import.platform")} hint={kind === "holdings" ? t("import.platformHoldingsHint") : t("import.platformPurchasesHint")}>
                <Input id="im-platform" value={platform} maxLength={80} list="im-platform-names" onChange={(e) => setPlatform(e.target.value)} />
                <datalist id="im-platform-names">{PLATFORMS.map((n) => <option key={n} value={n} />)}</datalist>
              </Field>
            )}
            <div className="space-y-1.5">
              <span className="text-sm font-medium">{t("import.file")}</span>
              <input ref={input} type="file" className="hidden" accept=".pdf,.csv,.txt,.xlsx,.xls,.xml,image/*" multiple={kind === "purchases"}
                onChange={(e) => void choose(Array.from(e.target.files ?? []))} />
              <Button type="button" variant="outline" className="w-full justify-start" disabled={checking} onClick={() => input.current?.click()}>
                {checking ? <Loader2 className="animate-spin" /> : <FileUp />} <span className="truncate">{checking ? t("import.checking") : fileLabel}</span>
              </Button>
              <DataSafetyLink />
            </div>
          </div>
          {kind === "transactions" && chosenAccount && statementCurrency && statementCurrency !== chosenAccount.currency && (
            <p role="status" className="mt-3 rounded-lg border border-warning/40 p-3 text-sm text-warning">
              {t("import.currencyMismatch", { statement: statementCurrency, account: chosenAccount.currency })}
            </p>
          )}
          {kind === "holdings" && <p className="mt-3 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">{t("import.platformTip")}</p>}
          {kind === "transactions" && accountChoice === "new" && (
            <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-border p-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field id="im-new-bank" label={t("import.newBank")}>
                <Input id="im-new-bank" value={newAccount.bank} maxLength={60} list="im-bank-names" placeholder="Postbank"
                  onChange={(e) => setNewAccount((n) => ({ ...n, bank: e.target.value }))} />
                <datalist id="im-bank-names">
                  {[...new Set([...importAccounts.map((a) => a.platform), ...BANKS.map((b) => b.name)])].map((b) => <option key={b} value={b} />)}
                </datalist>
              </Field>
              <Field id="im-new-name" label={t("import.newName")}>
                <Input id="im-new-name" value={newAccount.name} maxLength={80} placeholder={t("import.newNamePlaceholder")}
                  onChange={(e) => setNewAccount((n) => ({ ...n, name: e.target.value }))} />
              </Field>
              <Field id="im-new-kind" label={t("import.newType")}>
                <NativeSelect id="im-new-kind" value={newAccount.kind} onChange={(e) => setNewAccount((n) => ({ ...n, kind: e.target.value as NewAccount["kind"] }))}>
                  <option value="bank">{t("import.typeBank")}</option>
                  <option value="credit_card">{t("accounts.creditCard")}</option>
                </NativeSelect>
              </Field>
              <Field id="im-new-cur" label={t("plan.currency")}>
                <Input id="im-new-cur" value={newAccount.currency} maxLength={3} className="uppercase"
                  onChange={(e) => setNewAccount((n) => ({ ...n, currency: e.target.value.toUpperCase().replace(/[^A-Z]/g, "") }))} />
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
                <p className="mt-2 text-muted-foreground">{t(bankTip(statementSource ?? ""))}</p>
              </details>
              <p className="text-xs text-muted-foreground">{t("import.overlapHint")}</p>
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button onClick={extract} disabled={!files.length || busy || checking || (kind === "transactions" ? !accountReady : !platform.trim())}>
              {busy ? <Loader2 className="animate-spin" /> : <Upload />}{" "}
              {busy ? (progress && progress.total > 1 ? t("import.readingFile", { done: progress.done + 1, total: progress.total }) : t("import.reading")) : t("import.read")}
            </Button>
            {kind === "purchases" && (
              <Button variant="outline" disabled={busy} onClick={() => { setSources([]); setResult({ rows: [blankPurchase()], notes: t("import.byHandText") }); }}>
                <PenLine /> {t("import.byHand")}
              </Button>
            )}
            <p className="text-xs text-muted-foreground">{t("import.nothingSaved")}</p>
          </div>
        </Panel>
        </div>

        {result && (
          <Panel title={t("import.step2", { count: result.rows.length })} description={result.notes || t("import.step2Text")}
            action={kind === "transactions" ? (
              <NativeSelect aria-label={t("import.accountCurrency")} className="h-9 w-28" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {["EUR", "BGN", "USD", "GBP"].map((c) => <option key={c}>{c}</option>)}
              </NativeSelect>
            ) : undefined}
            bodyClassName="p-0">
            <div className="relative overflow-x-auto modern-scrollbar">
              {kind === "purchases" ? (
                <table className="w-full min-w-[720px] text-sm [&_td]:align-top">
                  <thead><tr className="border-b border-border text-left text-muted-foreground">
                    <th scope="col" className="px-4 py-2 font-medium">{t("accounts.date")}</th><th scope="col" className="px-2 py-2 font-medium">{t("import.orderNo")}</th>
                    <th scope="col" className="px-2 py-2 font-medium">{t("import.item")}</th><th scope="col" className="px-2 py-2 font-medium">{t("portfolio.kind")}</th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">{t("portfolio.quantity")}</th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">{t("import.total")}</th><th scope="col" className="px-2 py-2 font-medium">{t("plan.currency")}</th>
                    <th scope="col" className="w-10"><span className="sr-only">{t("import.remove")}</span></th>
                  </tr></thead>
                  <tbody>
                    {(result.rows as PurchaseRow[]).map((r, i) => (
                      <tr key={i} className="border-b border-border/60">
                        <td className="px-4 py-1.5"><Input aria-label={t("accounts.date")} type="date" min="1900-01-01" max="2100-12-31" {...cell(errors[i]?.date)} className={cn("h-9 w-40", errors[i]?.date && "border-destructive")} value={r.date} onChange={(e) => updateRow(i, { date: e.target.value })} /></td>
                        <td className="px-2 py-1.5">
                          <Input aria-label={t("import.orderNo")} className="h-9 w-28 stat-number" value={r.ref ?? ""} maxLength={60} onChange={(e) => updateRow(i, { ref: e.target.value || null })} />
                          {r.file && <p className="mt-0.5 max-w-[8rem] truncate text-xs text-muted-foreground" title={r.file}>{r.file}</p>}
                        </td>
                        <td className="px-2 py-1.5">
                          <Input aria-label={t("portfolio.symbol")} className="h-9 w-24 stat-number" value={r.symbol} maxLength={30} onChange={(e) => updateRow(i, { symbol: e.target.value.toUpperCase() })} />
                          <p className="mt-0.5 max-w-[12rem] truncate text-xs text-muted-foreground" title={r.name ?? ""}>{r.name}</p>
                        </td>
                        <td className="px-2 py-1.5">
                          <NativeSelect aria-label={t("import.assetType")} className="h-9 w-28" value={r.asset_class ?? "other"} onChange={(e) => updateRow(i, { asset_class: e.target.value })}>
                            {["gold", "silver", "crypto", "stock", "etf", "fund", "bond", "other"].map((c) => <option key={c} value={c}>{ASSET_CLASS_LABEL[c]}</option>)}
                          </NativeSelect>
                        </td>
                        <td className="px-2 py-1.5"><NumberCell label={t("portfolio.quantity")} kind="quantity" className="w-24" error={errors[i]?.quantity} value={r.quantity} onValue={(quantity) => updateRow(i, { quantity })} /></td>
                        <td className="px-2 py-1.5"><NumberCell label={t("import.total")} className="w-32" error={errors[i]?.total} value={r.total} onValue={(total) => updateRow(i, { total })} /></td>
                        <td className="px-2 py-1.5"><Input aria-label={t("plan.currency")} className="h-9 w-20" value={r.currency} maxLength={5} onChange={(e) => updateRow(i, { currency: e.target.value.toUpperCase() })} /></td>
                        <td className="px-2"><Button variant="ghost" size="icon" aria-label={t("import.removeRow")} onClick={() => removeRow(i)}><Trash2 className="h-4 w-4" /></Button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : kind === "transactions" ? (
                <TxReview rows={result.rows as TxRow[]} currency={chosenAccount?.currency ?? (accountChoice === "new" ? newAccount.currency : currency)} errors={errors} onChange={updateRow} onRemove={removeRow} />
              ) : (
                <table className="w-full min-w-[640px] text-sm [&_td]:align-top">
                  <thead><tr className="border-b border-border text-left text-muted-foreground">
                    <th scope="col" className="px-4 py-2 font-medium">{t("portfolio.symbol")}</th><th scope="col" className="px-2 py-2 font-medium">{t("portfolio.kind")}</th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">{t("portfolio.quantity")}</th><th scope="col" className="px-2 py-2 text-right font-medium">{t("import.avgPrice")}</th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">{t("import.currentPrice")}</th><th scope="col" className="px-2 py-2 font-medium">{t("plan.currency")}</th>
                    <th scope="col" className="w-10"><span className="sr-only">{t("import.remove")}</span></th>
                  </tr></thead>
                  <tbody>
                    {(result.rows as HoldingRow[]).map((r, i) => (
                      <tr key={i} className="border-b border-border/60">
                        <td className="px-4 py-1.5">
                          <Input aria-label={t("portfolio.symbol")} className="h-9 w-24 stat-number" value={r.symbol} maxLength={30} onChange={(e) => updateRow(i, { symbol: e.target.value.toUpperCase() })} />
                          <p className="mt-0.5 max-w-[10rem] truncate text-xs text-muted-foreground">{r.name}</p>
                        </td>
                        <td className="px-2 py-1.5">
                          <NativeSelect aria-label={t("import.assetType")} className="h-9 w-28" value={r.asset_class} onChange={(e) => updateRow(i, { asset_class: e.target.value })}>
                            {["stock", "etf", "crypto", "gold", "silver", "fund", "bond", "other"].map((c) => <option key={c} value={c}>{ASSET_CLASS_LABEL[c]}</option>)}
                          </NativeSelect>
                        </td>
                        <td className="px-2 py-1.5"><NumberCell label={t("portfolio.quantity")} kind="quantity" className="w-28" error={errors[i]?.quantity} value={r.quantity} onValue={(quantity) => updateRow(i, { quantity })} /></td>
                        <td className="px-2 py-1.5"><NumberCell label={t("import.avgPriceLong")} kind="quantity" className="w-28" error={errors[i]?.avg_cost} value={r.avg_cost} onValue={(avg_cost) => updateRow(i, { avg_cost })} /></td>
                        <td className="px-2 py-1.5"><NumberCell label={t("import.currentPrice")} kind="quantity" className="w-28" error={errors[i]?.price} value={r.price} onValue={(price) => updateRow(i, { price })} /></td>
                        <td className="px-2 py-1.5"><Input aria-label={t("plan.currency")} className="h-9 w-20" value={r.currency} maxLength={5} onChange={(e) => updateRow(i, { currency: e.target.value.toUpperCase() })} /></td>
                        <td className="px-2"><Button variant="ghost" size="icon" aria-label={t("import.removeRow")} onClick={() => removeRow(i)}><Trash2 className="h-4 w-4" /></Button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-4">
              {kind === "purchases" && <Button variant="ghost" className="mr-auto" onClick={addPurchaseRow}><Plus /> {t("import.addRow")}</Button>}
              {kind === "transactions" && (
                <Field id="im-closing" className="mr-auto w-full sm:w-80" label={targetIsCard ? t("import.closingOwed") : t("import.closingBalance")}
                  hint={t("import.closingHint")} error={closingErr}>
                  <NumberInput id="im-closing" signed={!targetIsCard} className="stat-number" value={closing} aria-invalid={!!closingErr}
                    onChange={(e) => setClosing(e.target.value)} />
                </Field>
              )}
              {badText && <p id="import-row-error" role="alert" className="basis-full text-right text-sm text-destructive">{badText}</p>}
              <Button variant="outline" onClick={() => setResult(null)}>{t("common.cancel")}</Button>
              <Button onClick={save} disabled={saving || !savable || !!badText || !!closingErr}>
                {saving ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} {t("import.saveRows", { count: savable })}
              </Button>
            </div>
          </Panel>
        )}
        <ImportHistory />
      </div>
    </Page>
  );
};

/**
 * A number in a row under review. The row keeps the text while it is typed and gets the number when the field is
 * left, so typing "2.5" never loses its point.
 */
function NumberCell({ value, kind = "money", label, error, className, onValue, signed }: {
  value: Typed; kind?: NumberKind; label: string; error?: string; className?: string; signed?: boolean; onValue: (v: Typed) => void;
}) {
  return (
    <NumberInput aria-label={label} kind={kind} signed={signed} {...cell(error)} className={cn("h-9 text-right stat-number", error && "border-destructive", className)}
      value={typedText(value, kind)} onChange={(e) => onValue(e.target.value)}
      onBlur={(e) => { const n = typedNumber(e.target.value, kind); if (typeof value === "string" && !Number.isNaN(n)) onValue(n); }} />
  );
}

/** A row's amount for the totals: 0 while it isn't a number. */
const amountOf = (r: TxRow) => typedNumber(r.amount) || 0;

/** The transactions review: every row has a tick (unticked rows are not saved), and totals cover the ticked rows. */
function TxReview({ rows, currency, errors, onChange, onRemove }: {
  rows: TxRow[]; currency: string; errors: RowErrors[];
  onChange: (i: number, patch: Partial<TxRow>) => void; onRemove: (i: number) => void;
}) {
  const picked = rows.filter((r) => !r.skip);
  const sumIn = picked.reduce((a, r) => a + Math.max(amountOf(r), 0), 0);
  const sumOut = picked.reduce((a, r) => a + Math.min(amountOf(r), 0), 0);
  const all = picked.length === rows.length;
  const existing = rows.filter((r) => r.exists).length;
  const here = (r: TxRow) => r.exists && <span className="ml-1 shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">{t("import.alreadyHere")}</span>;
  const setAll = (on: boolean) => rows.forEach((_, i) => onChange(i, { skip: !on }));
  const amountInput = (r: TxRow, i: number, className: string) => (
    <NumberCell label={t("accounts.amount")} signed className={cn(amountOf(r) > 0 && "text-success", className)} error={errors[i]?.amount}
      value={r.amount} onValue={(amount) => onChange(i, { amount })} />
  );
  return (
    <div>
      <div className="grid grid-cols-1 gap-2 border-b border-border p-4 sm:grid-cols-3">
        <Stat label={t("import.reviewSelected", { selected: picked.length, total: rows.length })} value={<span className="text-sm">{t("import.reviewUnticked")}</span>} />
        <Stat label={t("import.reviewIn")} value={<span className="text-success">{formatMoney(sumIn, currency)}</span>} />
        <Stat label={t("import.reviewOut")} value={formatMoney(sumOut, currency)} />
        {existing > 0 && <p className="text-xs text-muted-foreground sm:col-span-3">{t("import.existingText", { count: existing })}</p>}
      </div>
      <ul className="divide-y divide-border/60 lg:hidden">
        {rows.map((r, i) => (
          <li key={i} className={cn("space-y-2 p-4", r.skip && "opacity-50")}>
            <div className="flex items-center gap-3">
              <Checkbox aria-label={t("import.includeRow")} checked={!r.skip} onCheckedChange={(v) => onChange(i, { skip: v !== true })} />
              <Input aria-label={t("accounts.date")} type="date" min="1900-01-01" max="2100-12-31" {...cell(errors[i]?.date)} className={cn("h-9 min-w-0 flex-1", errors[i]?.date && "border-destructive")} value={r.date} onChange={(e) => onChange(i, { date: e.target.value })} />
              <Button variant="ghost" size="icon" aria-label={t("import.removeRow")} onClick={() => onRemove(i)}><Trash2 className="h-4 w-4" /></Button>
            </div>
            <div className="flex items-center gap-1">
              <Input aria-label={t("accounts.description")} className="h-9" maxLength={300} value={r.description} onChange={(e) => onChange(i, { description: e.target.value })} />
              {here(r)}
            </div>
            {amountInput(r, i, "w-full")}
          </li>
        ))}
      </ul>
      <table className="hidden w-full text-sm lg:table">
        <thead><tr className="border-b border-border text-left text-muted-foreground">
          <th scope="col" className="w-10 px-4 py-2"><Checkbox aria-label={t("import.includeAll")} checked={all} onCheckedChange={(v) => setAll(v === true)} /></th>
          <th scope="col" className="px-2 py-2 font-medium">{t("accounts.date")}</th><th scope="col" className="px-2 py-2 font-medium">{t("accounts.description")}</th>
          <th scope="col" className="px-2 py-2 text-right font-medium">{t("accounts.amount")}</th><th scope="col" className="w-10"><span className="sr-only">{t("import.remove")}</span></th>
        </tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className={cn("border-b border-border/60", r.skip && "opacity-50")}>
              <td className="px-4 py-1.5"><Checkbox aria-label={t("import.includeRow")} checked={!r.skip} onCheckedChange={(v) => onChange(i, { skip: v !== true })} /></td>
              <td className="px-2 py-1.5"><Input aria-label={t("accounts.date")} type="date" min="1900-01-01" max="2100-12-31" {...cell(errors[i]?.date)} className={cn("h-9 w-40", errors[i]?.date && "border-destructive")} value={r.date} onChange={(e) => onChange(i, { date: e.target.value })} /></td>
              <td className="px-2 py-1.5"><div className="flex items-center gap-1"><Input aria-label={t("accounts.description")} className="h-9" maxLength={300} value={r.description} onChange={(e) => onChange(i, { description: e.target.value })} />{here(r)}</div></td>
              <td className="px-2 py-1.5">{amountInput(r, i, "w-32")}</td>
              <td className="px-2"><Button variant="ghost" size="icon" aria-label={t("import.removeRow")} onClick={() => onRemove(i)}><Trash2 className="h-4 w-4" /></Button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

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
function AccountTile({ a, full, months, targets, onImport }: {
  a: OverviewAccount; full?: Account; months?: CoverageAccount; targets: Account[]; onImport: () => void;
}) {
  const [dialog, setDialog] = useState<"rename" | "merge" | "delete" | null>(null);
  const isCard = a.kind === "credit_card";
  const name = `${displayName(a.bank)} · ${accountLabel(a)}`;
  const balance = a.balance === null || a.balance === undefined ? null : Number(a.balance);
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
          <p className="label-mono text-muted-foreground">{isCard ? t("accounts.owed") : t("importHub.balance")}</p>
          {balance === null
            ? <Link to="/accounts" className="tap-target text-sm underline underline-offset-2">{t("importHub.setBalance")}</Link>
            : <Money value={isCard ? -balance : balance} currency={a.currency} className="stat-number text-lg" />}
        </div>
      </div>
      {months && <MonthStrip account={months} />}
      <div className="mt-auto flex items-center gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" className="h-10 flex-1 sm:flex-none" onClick={onImport}><FileUp /> {t("importHub.importStatement")}</Button>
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
      {full && <MergeAccount account={full} targets={targets} open={dialog === "merge"} onOpenChange={close} />}
      <DeleteImportedAccount id={a.id} name={name} open={dialog === "delete"} onOpenChange={close} />
    </li>
  );
}

/**
 * The Import page's overview (imports.overview), grouped by where imports go: bank accounts and cards (balance,
 * months with a statement), investment platforms (positions) and purchases (lots). Each row starts the next
 * import with its target chosen, and an imported account or platform can be deleted with all it holds.
 */
function ImportOverview({ accounts, onImport }: { accounts: Account[]; onImport: (k: Kind, target?: string) => void }) {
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
                targets={accounts.filter((o) => o.id !== a.id && o.currency === a.currency)}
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
                  {pl.portfolio && <Button size="sm" variant="outline" className="w-full sm:w-auto" onClick={() => onImport("holdings", pl.platform)}><FileUp /> {t("importHub.updatePositions")}</Button>}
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
                <Button size="sm" variant="outline" className="w-full sm:w-auto" onClick={() => onImport("purchases", pu.platform)}><FileUp /> {t("importHub.importInvoices")}</Button>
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
    <Panel title={t("importHub.history")} description={t("importHub.historyText")} bodyClassName="p-0">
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
