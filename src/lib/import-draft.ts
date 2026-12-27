/**
 * The import in progress: the chosen files, the rows under review and what was saved last. It is kept in memory,
 * outside the page, so a review survives leaving the page and the app lock, and reading a file goes on meanwhile.
 * Nothing is written to disk: closing the app drops it.
 */
import { useSyncExternalStore } from "react";
import { getLanguage, t, tMaybe } from "@/i18n";
import { withAiLimit } from "@/lib/ai-limit";
import { apiPost, finance } from "@/lib/api";
import { config } from "@/lib/config";
import type { Account } from "@/lib/finance-types";
import { formatDate, formatPeriod, todayIso } from "@/lib/format";
import { bytesToBase64, imageToJpegBase64 } from "@/lib/image";
import {
  badRow, closingAmount, closingDay, currencyCode, isSkipped, positionRows, purchaseRows, rowsToSave, savedSources, shortIban, statementRows,
  type Extracted, type HoldingRow, type Kind, type Position, type PurchaseRow, type Review, type Row, type TxRow,
} from "@/lib/import-review";
import { fileSizeIssue, MAX_CSV_ROWS, MAX_PDF_PAGES } from "@/lib/import-size";
import { asImportable, SpreadsheetError } from "@/lib/spreadsheet";

/** A new account for a statement: the bank, the owner's name for it, its type; its currency is the statement's until the user picks one. */
export interface NewAccount { bank: string; name: string; kind: "bank" | "credit_card"; currency: string | null }
interface Problem { title: string; text?: string }
/** What the last save did. */
export interface Saved {
  kind: Kind; count: number; skipped: number;
  /** A statement: its account and days, whether a newer balance stayed, and how sorting into categories goes. */
  accountId?: number; from?: string; to?: string; balanceKept?: boolean; sorting?: "running" | "later" | { done: number };
  /** Positions: the platform, and what the file didn't list: removed, or kept. Purchases: the plan months ticked off. */
  platform?: string; removed?: string[]; kept?: boolean; months?: string;
}
export interface Draft {
  kind: Kind;
  platform: string;
  files: { file: File; sha256: string }[];
  checking: boolean;
  reading: { done: number; total: number } | null;
  /** Where a statement goes: an account's id, "new", or "" while the accounts aren't known. */
  account: string;
  newAccount: NewAccount;
  review: Review | null;
  saving: boolean;
  saved: Saved | null;
  /** Why the files couldn't be chosen or read. */
  problem: Problem | null;
}
/** What the actions need from the page: the accounts a statement can go into, and a refresh of what other pages show. */
export interface Flow { accounts: Account[]; refresh: () => void }

export const LAST_ACCOUNT_KEY = "kontomate-import-account";
export const MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_PLATFORM: Record<Kind, string> = { holdings: "Revolut", transactions: "", purchases: "Tavex" };
const NO_ACCOUNT: NewAccount = { bank: "", name: "", kind: "bank", currency: null };

const NOTHING: Draft = {
  kind: "transactions", platform: "", files: [], checking: false, reading: null, account: "", newAccount: NO_ACCOUNT,
  review: null, saving: false, saved: null, problem: null,
};
let draft = NOTHING;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getDraft = () => draft;
export function setDraft(patch: Partial<Draft>) {
  draft = { ...draft, ...patch };
  listeners.forEach((l) => l());
}
/** After "Delete everything": the accounts the import was for are gone. */
export const resetDraft = () => setDraft(NOTHING);
export const useImportDraft = () => useSyncExternalStore(subscribe, getDraft, getDraft);
export const patchReview = (patch: Partial<Review>) => { if (draft.review) setDraft({ review: { ...draft.review, ...patch } }); };

const errorText = (e: unknown) => (e instanceof Error ? e.message : "");
/** The account a statement goes into; undefined for a new one. */
export const targetAccount = (accounts: Account[]) => accounts.find((a) => String(a.id) === draft.account);
const targetIsCard = (accounts: Account[]) => (draft.account === "new" ? draft.newAccount.kind : targetAccount(accounts)?.kind) === "credit_card";
/** Whether it is known where the file goes. */
export const targetReady = (accounts: Account[]) => (draft.kind !== "transactions" ? !!draft.platform.trim()
  : draft.account === "new" ? !!draft.newAccount.bank.trim() && !!draft.newAccount.name.trim() : !!targetAccount(accounts));
/**
 * Up to 2025 most accounts in Bulgaria were in leva. A statement from then that was read as euros, or without a currency,
 * may be wrong about it, so the review asks. Without an IBAN in it, the user's other accounts or language say where it is from.
 */
export function mayBeLeva({ iban, currency, period, rows }: Review, accounts: Account[]): boolean {
  const from = period?.from ?? (rows as TxRow[]).reduce((first, r) => (r.date && r.date < first ? r.date : first), "9999");
  const bulgarian = iban ? iban.startsWith("BG") : getLanguage() === "bg" || accounts.some((a) => a.iban?.startsWith("BG"));
  return (!currency || currency === "EUR") && bulgarian && from < "2026-01-01";
}
/** What the account of a statement in this currency is in: leva are euros now. */
const heldIn = (currency: string | null | undefined) => (currency === "BGN" ? "EUR" : currency);
/** The currency of the account a statement goes into; a new one has the statement's until the user picks one. */
export const accountCurrency = (accounts: Account[]) =>
  (draft.account === "new" ? draft.newAccount.currency ?? heldIn(draft.review?.currency) : targetAccount(accounts)?.currency) ?? "EUR";
/** The currency of the statement's amounts, whatever the account's is: the user's correction, else as it was read. An account in another one gets them converted. */
export const amountsCurrency = (accounts: Account[]) => draft.review?.amountsIn ?? draft.review?.currency ?? accountCurrency(accounts);

// --- Choosing -------------------------------------------------------------------------------------------------------

export function chooseKind(kind: Kind) {
  const untouched = !draft.platform.trim() || draft.platform === DEFAULT_PLATFORM[draft.kind];
  setDraft({ kind, platform: untouched ? DEFAULT_PLATFORM[kind] : draft.platform, files: kind === "purchases" ? draft.files : draft.files.slice(0, 1), review: null, problem: null });
}

/** The next import: what it is and where it goes, an account's id or a platform. False while files are looked up, read or saved: those would go there instead. */
export function startImport(kind: Kind, target: string): boolean {
  if (draft.checking || draft.reading || draft.saving) return false;
  chooseKind(kind);
  setDraft({ files: [], ...(kind === "transactions" ? { account: target } : { platform: target }) });
  return true;
}

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The files for the next import: each one once, and none that was imported before. */
export async function chooseFiles(picked: File[]) {
  if (!picked.length) return;
  setDraft({ files: [], review: null, saved: null, problem: null, checking: true });
  try {
    const hashed = await Promise.all(picked.map(async (file) => ({ file, sha256: await sha256Hex(file) })));
    const unique = hashed.filter((f, i) => hashed.findIndex((g) => g.sha256 === f.sha256) === i);
    const known = await finance<{ items: { sha256: string; file_name: string; imported_at: string }[] }>("imports.check", { hashes: unique.map((f) => f.sha256) });
    setDraft({
      files: unique.filter((f) => !known.items.some((k) => k.sha256 === f.sha256)),
      problem: known.items.length ? { title: t("import.alreadyImported", { count: known.items.length }), text: known.items.map((k) => t("import.importedOn", { name: k.file_name, date: formatDate(k.imported_at) })).join(", ") }
        : unique.length < hashed.length ? { title: t("import.sameFileTwice") } : null,
    });
  } catch (e) {
    setDraft({ problem: { title: t("import.readFailed"), text: errorText(e) } });
  } finally {
    setDraft({ checking: false });
  }
}

// --- Reading --------------------------------------------------------------------------------------------------------

/** Excel and XML become CSV first; a file that is too long or can't be opened is refused before anything is sent or counted. */
async function prepare({ file }: Draft["files"][number]): Promise<File | Problem> {
  if (file.size > MAX_BYTES) return { title: t("import.tooLarge"), text: t("import.upTo") };
  let ready: File;
  try {
    ready = await asImportable(file);
  } catch (e) {
    const code = e instanceof SpreadsheetError ? e.message : "bad_xlsx";
    return { title: t("import.readFailed"), text: `${file.name}: ${t(code === "old_xls" ? "import.oldXls" : code === "empty" ? "import.sheetEmpty" : "import.sheetUnreadable")}` };
  }
  const issue = await fileSizeIssue(ready);
  if (!issue) return ready;
  return { title: t("import.tooLong", { name: file.name }), text: t(issue === "pages" ? "import.tooManyPages" : "import.tooManyRows", { max: issue === "pages" ? MAX_PDF_PAGES : MAX_CSV_ROWS }) };
}

/** One AI call. Photos (incl. HEIC from iPhones) are re-encoded to JPEG; PDFs and CSVs go as they are. */
async function extract(file: File, kind: Kind, from: string): Promise<Extracted> {
  const isImage = file.type.startsWith("image/");
  const mime = isImage ? "image/jpeg" : file.type || (/\.(csv|txt)$/i.test(file.name) ? "text/csv" : "application/octet-stream");
  const data = isImage ? (await imageToJpegBase64(file, 2200)).data : await bytesToBase64(file);
  return withAiLimit(() => apiPost<Extracted>(config.routes.importExtract, { kind, platform: from, language: getLanguage(), file: { name: file.name, mime, data } }, 180_000));
}

/** Reads the chosen files, one after another, and opens the review. Each file costs an AI call, so a second click does nothing. */
export async function readFiles(flow: Flow) {
  const { files, kind, account, platform, newAccount } = draft;
  if (draft.reading || draft.checking || !files.length) return;
  setDraft({ reading: { done: 0, total: files.length }, review: null, saved: null, problem: null });
  try {
    const ready: File[] = [];
    for (const f of files) {
      const r = await prepare(f);
      if (!(r instanceof File)) { setDraft({ problem: r }); return; }
      ready.push(r);
    }
    // Only a hint for reading it.
    const from = kind === "transactions" ? targetAccount(flow.accounts)?.platform ?? newAccount.bank.trim() : platform.trim();
    const reads: { name: string; sha256: string; answer: Extracted }[] = [];
    const failed: Review["failed"] = [];
    for (const [i, { file, sha256 }] of files.entries()) {
      setDraft({ reading: { done: i, total: files.length } });
      // A bad file doesn't lose the others.
      try { reads.push({ name: file.name, sha256, answer: await extract(ready[i], kind, from) }); }
      catch (e) { failed.push({ name: file.name, error: errorText(e) }); }
      if (draft.files !== files) return; // everything was deleted meanwhile (resetDraft)
    }
    if (!reads.length) { setDraft({ problem: { title: t("import.readFailed"), text: failed[0].error } }); return; }
    const review = toReview(kind, reads, failed);
    if (!review.rows.length) { setDraft({ problem: { title: t("import.noRows"), text: review.note || t("import.noRowsText") } }); return; }
    setDraft({ kind, account, platform, newAccount }); // what was chosen for these files, whatever happened to the form meanwhile
    openReview(review, reads[0].answer.platform, flow.accounts);
    if (kind === "transactions") await checkRows(flow).catch(() => {});
    if (kind === "holdings") await checkPositions().catch(() => {});
  } finally {
    setDraft({ reading: null });
  }
}

const EMPTY_REVIEW = { warnings: [], failed: [], iban: null, period: null, currency: null, pickedByIban: false, amountsIn: null, closing: null, closingDate: null, keepMissing: false, problem: null };

function toReview(kind: Kind, reads: { name: string; sha256: string; answer: Extracted }[], failed: Review["failed"]): Review {
  const statement = kind === "transactions" ? reads[0].answer : undefined;
  const notes = reads.map((r) => r.answer.notes).filter(Boolean);
  // A position or purchase that names no currency is in the file's; a payment follows its statement (amountsCurrency).
  const rows = reads.flatMap(({ name, sha256, answer }) => (answer.rows ?? []).map((r) => ({ ...r,
    currency: currencyCode(r.currency) ?? (statement ? null : currencyCode(answer.currency) ?? r.currency), ...(kind === "purchases" && { file: name, sha: sha256 }) }) as Row));
  const named = new Set(rows.map((r) => r.currency));
  return { ...EMPTY_REVIEW, kind, failed, rows,
    sources: reads.map(({ name, sha256, answer }) => ({ name, sha256, rows: answer.rows?.length ?? 0 })),
    note: notes.length === 1 ? notes[0] ?? null : null,
    warnings: reads.flatMap((r) => r.answer.warnings ?? []),
    ...(statement && { iban: shortIban(statement.iban), period: statement.period ?? null, currency: currencyCode(statement.currency) ?? (named.size === 1 && rows[0].currency || null),
      closing: statement.closing_balance?.amount ?? null, closingDate: statement.closing_balance?.date ?? null }),
  };
}

/**
 * The account a statement is from. One IBAN can hold several currencies (Revolut), so its currency decides with it. Of
 * several, the user's choice, else the one statements go into rather than the connected one.
 */
function accountOf({ iban, currency }: Review, accounts: Account[]): Account | undefined {
  const fits = accounts.filter((a) => iban && shortIban(a.iban) === iban && (!currency || a.currency === heldIn(currency)));
  return fits.find((a) => String(a.id) === draft.account) ?? fits.find((a) => a.provider === "import") ?? fits[0];
}

/** The account stays the user's choice; the statement only helps: its IBAN picks the matching account, its bank fills in a new one. */
function openReview(review: Review, platform: string | null | undefined, accounts: Account[]) {
  const match = accountOf(review, accounts);
  setDraft({
    review: { ...review, pickedByIban: !!match && String(match.id) !== draft.account },
    ...(match && { account: String(match.id) }),
    ...(!match && draft.account === "new" && { newAccount: { ...draft.newAccount, bank: draft.newAccount.bank || (platform ?? "").slice(0, 60) } }),
    ...(review.kind === "holdings" && platform && { platform }),
  });
}

// --- The review -----------------------------------------------------------------------------------------------------

export const discardReview = () => setDraft({ review: null });
export function updateRow(i: number, patch: Partial<TxRow & HoldingRow & PurchaseRow>) {
  if (draft.review) patchReview({ rows: draft.review.rows.map((row, j) => (j === i ? { ...row, ...patch } : row)), problem: null });
}
export const removeRow = (i: number) => { if (draft.review) patchReview({ rows: draft.review.rows.filter((_, j) => j !== i), problem: null }); };
export const tickAll = (on: boolean) => { if (draft.review) patchReview({ rows: (draft.review.rows as TxRow[]).map((r) => ({ ...r, skip: !on })), problem: null }); };
/** A purchase typed by hand: one gram of gold bought today, or like the row above. */
export function addPurchase() {
  const last = draft.review?.rows.at(-1) as PurchaseRow | undefined;
  const row: PurchaseRow = { date: todayIso(), symbol: "XAU", name: null, asset_class: "gold", quantity: 1, ref: null, total: null, currency: "EUR",
    ...(last && { symbol: last.symbol, asset_class: last.asset_class, currency: last.currency }) };
  if (draft.review) patchReview({ rows: [...draft.review.rows, row], problem: null });
  else setDraft({ saved: null, problem: null, review: { ...EMPTY_REVIEW, kind: "purchases", rows: [row], sources: [], note: t("import.byHandText") } });
}

/** Marks the rows the chosen account already has, or probably has. True when that changes which rows a save would store. */
export async function checkRows({ accounts }: Pick<Flow, "accounts">): Promise<boolean> {
  const { review, account } = draft;
  if (review?.kind !== "transactions") return false;
  const rows = review.rows as TxRow[];
  let existing: number[] = [], likely: number[] = [];
  if (targetAccount(accounts)) {
    const sent = statementRows(review, amountsCurrency(accounts)).map(({ skip: _skip, ...r }) => r);
    ({ existing, likely = [] } = await finance<{ existing: number[]; likely?: number[] }>("transactions.import_check", { account_id: Number(account), rows: sent }));
    if (draft.review?.rows !== rows || draft.account !== account) return false; // changed meanwhile: the page checks again
  }
  const marked = rows.map((r, i): TxRow => ({ ...r, mark: existing.includes(i) ? "existing" : likely.includes(i) ? "likely" : undefined }));
  if (marked.some((r, i) => r.mark !== rows[i].mark)) patchReview({ rows: marked });
  return marked.some((r, i) => isSkipped(r) !== isSkipped(rows[i]));
}

/** What the platform has and the file doesn't list. True when that isn't what the review shows. */
export async function checkPositions(): Promise<boolean> {
  const { review, platform } = draft;
  if (review?.kind !== "holdings") return false;
  const { missing } = await finance<{ missing: Position[] }>("portfolio.import_check", { platform: platform.trim(), rows: positionRows(review) });
  if (draft.review?.rows !== review.rows || draft.platform !== platform) return false;
  const ids = (list: Position[] = []) => list.map((p) => p.id).sort().join();
  const changed = review.missing === undefined ? missing.length > 0 : ids(missing) !== ids(review.missing);
  patchReview({ missing });
  return changed && !review.keepMissing;
}

// --- Saving ---------------------------------------------------------------------------------------------------------

/** What keeps the review from being saved, as a sentence; undefined when nothing does. */
export function saveBlocker(accounts: Account[]): string | undefined {
  const { review } = draft;
  if (!review) return undefined;
  const bad = badRow(review);
  if (bad) return `${tMaybe("error.row_invalid", { param: String(bad.row) }) ?? ""} ${bad.error}`.trim();
  if (Number.isNaN(closingAmount(review, targetIsCard(accounts)))) return tMaybe("error.invalid_amount");
  if (!targetReady(accounts)) return t(review.kind === "transactions" ? "import.needAccount" : "import.needPlatform");
  // A statement whose rows are all there already can still set the balance.
  if (!rowsToSave(review) && (review.kind !== "transactions" || closingAmount(review, false) === null)) return t("import.needRows");
  return undefined;
}

/** Saves the review. The rows are compared with the account once more; if that changes what is saved, it is shown first. */
export async function saveReview(flow: Flow) {
  if (!draft.review || draft.saving || saveBlocker(flow.accounts)) return;
  setDraft({ saving: true });
  patchReview({ problem: null });
  try {
    if (await checkRows(flow)) { patchReview({ problem: t("import.recheckRows") }); return; }
    if (await checkPositions()) { patchReview({ problem: t("import.recheckPositions") }); return; }
    const saved = await store(draft.review!, flow.accounts);
    flow.refresh(); // before a new account is chosen: the page then waits for the list that has it
    setDraft({ review: null, files: [], saved, ...(saved.accountId && { account: String(saved.accountId), newAccount: NO_ACCOUNT }) });
    if (saved.kind === "transactions" && saved.count) void sortNow(saved, flow.refresh);
  } catch (e) {
    patchReview({ problem: `${t("import.notSaved")}. ${errorText(e)}` });
  } finally {
    setDraft({ saving: false });
  }
}

async function store(review: Review, accounts: Account[]): Promise<Saved> {
  const { kind } = review, files = savedSources(review), platform = draft.platform.trim();
  if (kind === "purchases") {
    const r = await finance<{ added: number; skipped: number; months: { name: string; period: string }[] }>("portfolio.record_purchases", { platform, rows: purchaseRows(review), files });
    return { kind, count: r.added, skipped: r.skipped, platform, months: r.months.map((m) => `${m.name} (${formatPeriod(m.period)})`).join(", ") };
  }
  if (kind === "holdings") {
    const r = await finance<{ imported: number; removed?: Position[] }>("portfolio.import_holdings", { platform, rows: positionRows(review), files, ...(review.keepMissing && { keep_missing: true }) });
    return { kind, count: r.imported, skipped: 0, platform, removed: (r.removed ?? []).map((p) => p.symbol), kept: review.keepMissing && !!review.missing?.length };
  }
  const currency = amountsCurrency(accounts), amount = closingAmount(review, targetIsCard(accounts)), day = closingDay(review);
  const { newAccount } = draft;
  const r = await finance<{ inserted: number; skipped?: number; account_id: number; balance_kept?: boolean }>("transactions.import", {
    ...(draft.account === "new" ? { new_account: { bank: newAccount.bank.trim(), name: newAccount.name.trim(), kind: newAccount.kind, currency: accountCurrency(accounts) } } : { account_id: Number(draft.account) }),
    rows: statementRows(review, currency), files, ...(review.iban && { iban: review.iban }),
    ...(amount !== null && { closing_balance: { amount, ...(day && { date: day }), currency } }),
  });
  localStorage.setItem(LAST_ACCOUNT_KEY, String(r.account_id));
  const days = (review.rows as TxRow[]).filter((x) => !isSkipped(x)).map((x) => x.date).sort();
  return { kind, count: r.inserted, skipped: r.skipped ?? 0, accountId: r.account_id, from: days[0], to: days.at(-1), balanceKept: !!r.balance_kept, sorting: r.inserted ? "running" : undefined };
}

/**
 * Sorts the new rows into categories now, not at the next hourly job: /api/categorize applies the saved rules and lets
 * the AI do up to 60 rows per call; it is called again while rows remain and each call did some. If it fails, the
 * hourly job still does it.
 */
async function sortNow(saved: Saved, refresh: () => void) {
  let current = saved, total = 0;
  const show = (sorting: Saved["sorting"]) => {
    if (draft.saved !== current) return; // the next import has started
    current = { ...current, sorting };
    setDraft({ saved: current });
  };
  try {
    for (let i = 0; i < 40; i++) {
      const r = await withAiLimit(() => apiPost<{ updated?: number; remaining?: number }>(config.routes.categorize, {}, 120_000));
      const updated = Number(r.updated) || 0;
      total += updated;
      refresh();
      if (!(Number(r.remaining) > 0) || updated === 0) break;
    }
    show({ done: total });
  } catch {
    show("later");
  }
}
