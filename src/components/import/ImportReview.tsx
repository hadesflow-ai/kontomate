import { memo } from "react";
import { Link } from "react-router";
import { CheckCircle2, Loader2, Plus, Trash2, X } from "lucide-react";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import { Notice } from "@/components/finance/Notice";
import { NumberInput } from "@/components/finance/NumberInput";
import { Field, Money, NativeSelect, Panel, Stat } from "@/components/finance/ui";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { getLanguage, t } from "@/i18n";
import type { Account } from "@/lib/finance-types";
import { ASSET_CLASS_LABEL, formatDate, formatMoney, formatQuantity, valuesHidden } from "@/lib/format";
import {
  accountCurrency, addPurchase, amountsCurrency, getDraft, mayBeLeva, patchReview, removeRow, saveBlocker, saveReview, targetAccount, tickAll, updateRow, useImportDraft,
  type Flow, type Saved,
} from "@/lib/import-draft";
import {
  closingAmount, closingDay, foreignCurrency, isSkipped, rowErrors, rowsToSave, shortIban,
  type HoldingRow, type PurchaseRow, type Review, type TxRow,
} from "@/lib/import-review";
import { accountLabel, displayName } from "@/lib/seed-names";
import { cn } from "@/lib/utils";
import { amountError, dateError, invalidProps, typedNumber, typedText, type NumberKind, type Typed } from "@/lib/validate";

const MIN = "1900-01-01", MAX = "2100-12-31";
/** aria for a cell with a bad value (it also gets a red border); the message is the line above the Save button. */
const cell = (err: string | undefined) => ({ "aria-invalid": !!err, "aria-describedby": err ? "import-blocker" : undefined });
const bad = (err: string | undefined) => err && "border-destructive";

/** Where a statement goes, as the account list names it. */
function accountTitle(accounts: Account[], draft = getDraft()): string {
  const a = targetAccount(accounts);
  return a ? `${displayName(a.platform)} · ${accountLabel(a)}` : [draft.newAccount.bank.trim(), draft.newAccount.name.trim()].filter(Boolean).join(" · ");
}

/** The rows read from a file: the user checks them here before anything is saved (state and saving: lib/import-draft.ts). */
export function ImportReview({ flow, onCancel }: { flow: Flow; onCancel: () => void }) {
  const draft = useImportDraft();
  const review = draft.review;
  if (!review) return null;
  const { kind, rows } = review;
  const blocker = saveBlocker(flow.accounts), count = rowsToSave(review);
  const removing = kind === "holdings" && !review.keepMissing ? review.missing?.length ?? 0 : 0;
  return (
    <Panel title={t("import.step2", { count: rows.length })} description={review.note || t("import.step2Text")} bodyClassName="p-0 sm:p-0">
      <fieldset disabled={draft.saving} className="min-w-0">
        <ReviewNotices review={review} accounts={flow.accounts} />
        <div className="relative overflow-x-auto modern-scrollbar">
          {kind === "purchases" ? <PurchaseTable rows={rows as PurchaseRow[]} />
            : kind === "holdings" ? <HoldingTable rows={rows as HoldingRow[]} />
            : <TxReview review={review} currency={amountsCurrency(flow.accounts)} />}
        </div>
        {kind === "transactions" && <ClosingBalance review={review} accounts={flow.accounts} />}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-4">
          {kind === "purchases" && <Button variant="ghost" className="mr-auto" onClick={addPurchase}><Plus /> {t("import.addRow")}</Button>}
          {review.problem && <Notice tone="error" className="basis-full"><p>{review.problem}</p></Notice>}
          {blocker && <p id="import-blocker" role="status" className="basis-full text-right text-sm text-destructive">{blocker}</p>}
          <Button variant="outline" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button onClick={() => void saveReview(flow)} disabled={draft.saving || !!blocker}>
            {draft.saving ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}{" "}
            {removing ? t("import.saveAndRemove", { count, removed: removing }) : count ? t("import.saveRows", { count }) : t("import.saveBalance")}
          </Button>
        </div>
      </fieldset>
    </Panel>
  );
}

/** What to know before saving: where the rows go, what the statement says, and what may be missing or wrong. */
function ReviewNotices({ review, accounts }: { review: Review; accounts: Account[] }) {
  const account = targetAccount(accounts), several = review.sources.length + review.failed.length > 1;
  const statement = review.kind === "transactions";
  const facts = [review.iban, review.period && `${formatDate(review.period.from)} – ${formatDate(review.period.to)}`].filter(Boolean).join(", ");
  const otherIban = statement && review.iban && account?.iban && shortIban(account.iban) !== review.iban ? account.iban : null;
  const missing = review.missing ?? [];
  return (
    <div className="space-y-3 px-4 pb-4 pt-2 text-sm empty:hidden sm:px-5">
      {statement && (
        <p>
          {t("import.goesInto", { account: accountTitle(accounts) })}{review.pickedByIban && account && shortIban(account.iban) === review.iban && ` ${t("import.pickedByIban")}`}
          {facts && <span className="block text-muted-foreground">{t("import.statementFacts", { facts })}</span>}
        </p>
      )}
      {(review.warnings.length > 0 || review.failed.length > 0) && (
        <Notice>
          {review.failed.map((f) => <p key={f.name}>{t("import.fileFailed", f)}</p>)}
          {review.warnings.map((w, i) => (
            <p key={i}>{several && `${w.file}: `}{t(`import.warn.${w.code}`, { rows: w.rows ?? 0, lines: w.lines ?? 0, failed: w.failed ?? 0, parts: w.parts ?? 0 })}</p>
          ))}
          {review.warnings.length > 0 && <p>{t("import.warn.compare")}</p>}
        </Notice>
      )}
      {otherIban && <Notice><p>{t("import.ibanMismatch", { statement: review.iban!, account: otherIban })}</p></Notice>}
      {statement && <CurrencyNotice review={review} accounts={accounts} />}
      {missing.length > 0 && (
        <Notice tone={review.keepMissing ? "info" : "warning"} title={t(review.keepMissing ? "import.missingKept" : "import.missingTitle", { count: missing.length })}>
          <ul className="gap-x-6 sm:columns-2">
            {missing.map((p) => (
              <li key={p.id} className="flex items-baseline justify-between gap-3 break-inside-avoid py-0.5">
                <span className="min-w-0 truncate"><span className="font-medium">{p.symbol}</span> <span className="text-muted-foreground">{formatQuantity(p.quantity)}</span></span>
                <Money value={p.value_eur} className="shrink-0" />
              </li>
            ))}
          </ul>
          <label className="flex cursor-pointer items-start gap-2.5 pt-2">
            <Checkbox className="mt-0.5" checked={review.keepMissing} onCheckedChange={(v) => patchReview({ keepMissing: v === true, problem: null })} />
            {t("import.keepMissing")}
          </label>
        </Notice>
      )}
    </div>
  );
}

/** A statement in another currency than its account, or in one that couldn't be read: the amounts are converted, and the user can correct what they are in. */
function CurrencyNotice({ review, accounts }: { review: Review; accounts: Account[] }) {
  const account = accountCurrency(accounts), amounts = amountsCurrency(accounts), read = review.currency, old = mayBeLeva(review, accounts);
  const asRead = read === account && amounts === account;
  if (asRead && !old) return null;
  return (
    <Notice tone={asRead ? "info" : "warning"}>
      <p>
        {amounts === "BGN" && account === "EUR" ? t("import.currencyLeva")
          : amounts !== account ? `${t("import.currencyMismatch", { statement: amounts, account })}${targetAccount(accounts) ? ` ${t("import.checkAccount")}` : ""}`
          : asRead ? t("import.currencyOld") : read ? t("import.currencyCorrected", { statement: read, account }) : t("import.currencyUnknown")}
      </p>
      <label className="flex flex-wrap items-center gap-2 pt-1">
        {t("import.amountsIn")}
        <CurrencySelect className="h-10 w-24" value={amounts} read={old ? "BGN" : read} onChange={(e) => patchReview({ amountsIn: e.target.value, problem: null })} />
      </label>
    </Notice>
  );
}

/** The balance at the end of the statement, as read from it: the account's balance follows from it. */
function ClosingBalance({ review, accounts }: { review: Review; accounts: Account[] }) {
  const { closing } = review;
  const isCard = (targetAccount(accounts)?.kind ?? getDraft().newAccount.kind) === "credit_card";
  const err = typeof closing === "string" ? amountError(closing, { negative: true }) : undefined;
  const day = closingDay(review), dayErr = dateError(day);
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-border p-4 sm:grid-cols-[minmax(0,20rem)_12rem]">
      <Field id="im-closing" label={t(isCard ? "import.closingOwed" : "import.closingBalance")} hint={t("import.closingHint")} error={err}>
        <div className="relative">
          <NumberInput id="im-closing" signed className="pr-14 stat-number" value={typeof closing === "number" && isCard ? typedText(-closing) : typedText(closing)}
            {...invalidProps("im-closing", err)} onChange={(e) => patchReview({ closing: e.target.value, problem: null })}
            onBlur={() => {
              const now = getDraft().review, n = now && closingAmount(now, isCard);
              if (typeof now?.closing === "string" && !Number.isNaN(n)) patchReview({ closing: n });
            }} />
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground" aria-hidden>{amountsCurrency(accounts)}</span>
        </div>
      </Field>
      <Field id="im-closing-day" label={t("import.closingDate")} error={dayErr}>
        <Input id="im-closing-day" type="date" min={MIN} max={MAX} value={day} {...invalidProps("im-closing-day", dayErr)} onChange={(e) => patchReview({ closingDate: e.target.value })} />
      </Field>
    </div>
  );
}

/**
 * A number in a row. The row keeps the text while it is typed and gets the number when the field is left, so typing
 * "2.5" never loses its point.
 */
function NumberCell({ value, kind = "money", label, error, className, onValue, ...props }: {
  value: Typed; kind?: NumberKind; label: string; error?: string; className?: string; signed?: boolean; isPublic?: boolean; onValue: (v: Typed) => void;
}) {
  return (
    <NumberInput aria-label={label} kind={kind} {...props} {...cell(error)} className={cn("h-9 text-right stat-number", bad(error), className)}
      value={typedText(value, kind)} onChange={(e) => onValue(e.target.value)}
      onBlur={() => { const n = typedNumber(value, kind); if (typeof value === "string" && !Number.isNaN(n)) onValue(n); }} />
  );
}

/** A statement's rows: every one has a tick (rows without it aren't saved), and the totals cover the ticked ones. */
function TxReview({ review, currency }: { review: Review; currency: string }) {
  const rows = review.rows as TxRow[];
  const picked = rows.filter((r) => !isSkipped(r)), marked = (mark: TxRow["mark"]) => rows.filter((r) => r.mark === mark).length;
  const existing = marked("existing"), likely = marked("likely");
  /** Per currency, as a card statement can hold payments abroad: "1.200,00 € + 35,00 $". */
  const total = (sign: 1 | -1) => {
    const by = new Map([[currency, 0]]);
    for (const r of picked) {
      const n = typedNumber(r.amount) || 0, c = foreignCurrency(review, r) ?? currency;
      if (n * sign > 0) by.set(c, (by.get(c) ?? 0) + n);
    }
    const sums = [...by].filter(([, n]) => n);
    return (sums.length ? sums : [[currency, 0] as const]).map(([c, n]) => formatMoney(n, c)).join(" + ");
  };
  // Also props: the rows are drawn again only when they change, or when the language does or amounts are hidden.
  const lang = getLanguage(), hidden = valuesHidden();
  const lines = (wide: boolean) => rows.map((r, i) => <TxLine key={i} r={r} i={i} wide={wide} foreign={foreignCurrency(review, r)} lang={lang} hidden={hidden} />);
  return (
    <div>
      <div className="grid grid-cols-1 gap-2 border-y border-border p-4 sm:grid-cols-3">
        <Stat label={t("import.reviewSelected", { selected: picked.length, total: rows.length })} value={<span className="text-sm">{t("import.reviewUnticked")}</span>} />
        <Stat label={t("import.reviewIn")} value={<span className="text-success">{total(1)}</span>} />
        <Stat label={t("import.reviewOut")} value={total(-1)} />
        {existing > 0 && <p className="text-xs text-muted-foreground sm:col-span-3">{t("import.existingText", { count: existing })}</p>}
        {likely > 0 && <p className="text-sm sm:col-span-3">{t("import.likelyText", { count: likely })}</p>}
      </div>
      <ul className="divide-y divide-border/60 lg:hidden">{lines(false)}</ul>
      <table className="hidden w-full text-sm lg:table">
        <thead><tr className="border-b border-border text-left text-muted-foreground">
          <th scope="col" className="w-10 px-4 py-2"><Checkbox aria-label={t("import.includeAll")} checked={picked.length + existing === rows.length} onCheckedChange={(v) => tickAll(v === true)} /></th>
          <th scope="col" className="px-2 py-2 font-medium">{t("accounts.date")}</th><th scope="col" className="px-2 py-2 font-medium">{t("accounts.description")}</th>
          <th scope="col" className="px-4 py-2 text-right font-medium">{t("accounts.amount")}</th>
        </tr></thead>
        <tbody>{lines(true)}</tbody>
      </table>
    </div>
  );
}

const TxLine = memo(function TxLine({ r, i, wide, foreign }: { r: TxRow; i: number; wide: boolean; foreign: string | null; lang: string; hidden: boolean }) {
  const skipped = isSkipped(r), err = rowErrors("transactions", r);
  const faded = skipped && r.mark !== "likely"; // a likely one is still for the user to decide
  // What the account already has is never saved again, so there is nothing to tick.
  const tick = (
    <Checkbox aria-label={t("import.includeRow")} checked={!skipped} disabled={r.mark === "existing"} onCheckedChange={(v) => updateRow(i, { skip: v !== true })}
      className={wide ? undefined : "relative after:absolute after:-inset-3.5 after:content-['']"} />
  );
  const date = (className: string) => (
    <Input aria-label={t("accounts.date")} type="date" min={MIN} max={MAX} {...cell(err.date)} className={cn("h-9", bad(err.date), className)}
      value={r.date} onChange={(e) => updateRow(i, { date: e.target.value })} />
  );
  const text = (
    <div className="flex items-center gap-2">
      <Input aria-label={t("accounts.description")} className="h-9" maxLength={300} value={r.description} onChange={(e) => updateRow(i, { description: e.target.value })} />
      {r.mark && <span className={cn("shrink-0 rounded border px-1.5 py-0.5 text-[11px]", r.mark === "likely" ? "border-warning/40 text-foreground" : "border-border text-muted-foreground")}>
        {t(r.mark === "likely" ? "import.likelyHere" : "import.alreadyHere")}</span>}
    </div>
  );
  const amount = (className: string) => (
    <div className="flex items-center justify-end gap-1.5">
      <NumberCell label={t("accounts.amount")} signed className={cn((typedNumber(r.amount) || 0) > 0 && "text-success", className)} error={err.amount}
        value={r.amount} onValue={(v) => updateRow(i, { amount: v })} />
      {foreign && <span className="text-xs text-muted-foreground">{foreign}</span>}
    </div>
  );
  if (!wide) {
    return (
      <li className={cn("space-y-2 p-4", faded && "opacity-60")}>
        <div className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-center gap-3">{tick}{date("min-w-0 px-2")}{amount("min-w-0")}</div>
        {text}
      </li>
    );
  }
  return (
    <tr className={cn("border-b border-border/60", faded && "opacity-60")}>
      <td className="px-4 py-1.5">{tick}</td>
      <td className="px-2 py-1.5">{date("w-40")}</td>
      <td className="w-full px-2 py-1.5">{text}</td>
      <td className="px-4 py-1.5">{amount("w-32")}</td>
    </tr>
  );
});

const removeButton = (i: number) => <Button variant="ghost" size="icon" aria-label={t("import.removeRow")} onClick={() => removeRow(i)}><Trash2 className="h-4 w-4" /></Button>;
const symbolCell = (r: HoldingRow | PurchaseRow, i: number) => (
  <>
    <Input aria-label={t("portfolio.symbol")} className="h-9 w-24 stat-number" value={r.symbol} maxLength={30} onChange={(e) => updateRow(i, { symbol: e.target.value.toUpperCase() })} />
    <p className="mt-0.5 max-w-[12rem] truncate text-xs text-muted-foreground" title={r.name ?? ""}>{r.name}</p>
  </>
);
const classCell = (r: HoldingRow | PurchaseRow, i: number, classes: string[]) => (
  <NativeSelect aria-label={t("import.assetType")} className="h-9 w-28" value={r.asset_class ?? "other"} onChange={(e) => updateRow(i, { asset_class: e.target.value })}>
    {classes.map((c) => <option key={c} value={c}>{ASSET_CLASS_LABEL[c]}</option>)}
  </NativeSelect>
);
const currencyCell = (r: HoldingRow | PurchaseRow, i: number) => (
  <Input aria-label={t("plan.currency")} className="h-9 w-20" value={r.currency} maxLength={5} onChange={(e) => updateRow(i, { currency: e.target.value.toUpperCase() })} />
);

function PurchaseTable({ rows }: { rows: PurchaseRow[] }) {
  return (
    <table className="w-full min-w-[720px] text-sm [&_td]:align-top">
      <thead><tr className="border-b border-border text-left text-muted-foreground">
        <th scope="col" className="px-4 py-2 font-medium">{t("accounts.date")}</th><th scope="col" className="px-2 py-2 font-medium">{t("import.orderNo")}</th>
        <th scope="col" className="px-2 py-2 font-medium">{t("import.item")}</th><th scope="col" className="px-2 py-2 font-medium">{t("portfolio.kind")}</th>
        <th scope="col" className="px-2 py-2 text-right font-medium">{t("portfolio.quantity")}</th>
        <th scope="col" className="px-2 py-2 text-right font-medium">{t("import.total")}</th><th scope="col" className="px-2 py-2 font-medium">{t("plan.currency")}</th>
        <th scope="col" className="w-10"><span className="sr-only">{t("import.remove")}</span></th>
      </tr></thead>
      <tbody>
        {rows.map((r, i) => {
          const err = rowErrors("purchases", r);
          return (
            <tr key={i} className="border-b border-border/60">
              <td className="px-4 py-1.5"><Input aria-label={t("accounts.date")} type="date" min={MIN} max={MAX} {...cell(err.date)} className={cn("h-9 w-40", bad(err.date))} value={r.date} onChange={(e) => updateRow(i, { date: e.target.value })} /></td>
              <td className="px-2 py-1.5">
                <Input aria-label={t("import.orderNo")} className="h-9 w-28 stat-number" value={r.ref ?? ""} maxLength={60} onChange={(e) => updateRow(i, { ref: e.target.value || null })} />
                {r.file && <p className="mt-0.5 max-w-[8rem] truncate text-xs text-muted-foreground" title={r.file}>{r.file}</p>}
              </td>
              <td className="px-2 py-1.5">{symbolCell(r, i)}</td>
              <td className="px-2 py-1.5">{classCell(r, i, ["gold", "silver", "crypto", "stock", "etf", "fund", "bond", "other"])}</td>
              <td className="px-2 py-1.5"><NumberCell label={t("portfolio.quantity")} kind="quantity" className="w-24" error={err.quantity} value={r.quantity} onValue={(quantity) => updateRow(i, { quantity })} /></td>
              <td className="px-2 py-1.5"><NumberCell label={t("import.total")} className="w-32" error={err.total} value={r.total} onValue={(total) => updateRow(i, { total })} /></td>
              <td className="px-2 py-1.5">{currencyCell(r, i)}</td>
              <td className="px-2">{removeButton(i)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function HoldingTable({ rows }: { rows: HoldingRow[] }) {
  return (
    <table className="w-full min-w-[640px] text-sm [&_td]:align-top">
      <thead><tr className="border-b border-border text-left text-muted-foreground">
        <th scope="col" className="px-4 py-2 font-medium">{t("portfolio.symbol")}</th><th scope="col" className="px-2 py-2 font-medium">{t("portfolio.kind")}</th>
        <th scope="col" className="px-2 py-2 text-right font-medium">{t("portfolio.quantity")}</th><th scope="col" className="px-2 py-2 text-right font-medium">{t("import.avgPrice")}</th>
        <th scope="col" className="px-2 py-2 text-right font-medium">{t("import.currentPrice")}</th><th scope="col" className="px-2 py-2 font-medium">{t("plan.currency")}</th>
        <th scope="col" className="w-10"><span className="sr-only">{t("import.remove")}</span></th>
      </tr></thead>
      <tbody>
        {rows.map((r, i) => {
          const err = rowErrors("holdings", r);
          return (
            <tr key={i} className="border-b border-border/60">
              <td className="px-4 py-1.5">{symbolCell(r, i)}</td>
              <td className="px-2 py-1.5">{classCell(r, i, ["stock", "etf", "crypto", "gold", "silver", "fund", "bond", "other"])}</td>
              <td className="px-2 py-1.5"><NumberCell label={t("portfolio.quantity")} kind="quantity" className="w-28" error={err.quantity} value={r.quantity} onValue={(quantity) => updateRow(i, { quantity })} /></td>
              <td className="px-2 py-1.5"><NumberCell label={t("import.avgPriceLong")} kind="quantity" className="w-28" error={err.avg_cost} value={r.avg_cost} onValue={(avg_cost) => updateRow(i, { avg_cost })} /></td>
              <td className="px-2 py-1.5"><NumberCell label={t("import.currentPrice")} kind="quantity" isPublic className="w-28" error={err.price} value={r.price} onValue={(price) => updateRow(i, { price })} /></td>
              <td className="px-2 py-1.5">{currencyCell(r, i)}</td>
              <td className="px-2">{removeButton(i)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** What the last import did, until the next one: how much, where, what was left out, and the way to see it. */
export function ImportResult({ saved, accounts, onClose }: { saved: Saved; accounts: Account[]; onClose: () => void }) {
  const { kind, count, sorting } = saved;
  const account = accounts.find((a) => a.id === saved.accountId);
  const platform = saved.platform ?? "";
  const lines = [
    account && `${displayName(account.platform)} · ${accountLabel(account)}`,
    kind === "holdings" && t(saved.kept ? "import.othersKept" : "import.replaced", { platform }),
    saved.removed?.length ? t("import.removed", { list: saved.removed.join(", ") }) : "",
    saved.skipped > 0 && t(kind === "purchases" ? "import.purchasesSkipped" : "import.importedSkipped", { count: saved.skipped }),
    saved.months && t("import.monthsMarked", { months: saved.months }),
    saved.balanceKept && t("import.balanceKept"),
    sorting === "later" && t("import.categorizeLater"),
    typeof sorting === "object" && (sorting.done ? t("import.categorized", { count: sorting.done }) : t("import.categorizedNone")),
  ].filter(Boolean);
  const query = new URLSearchParams({ account: String(saved.accountId ?? ""), ...(saved.from && saved.to && { from: saved.from, to: saved.to }) });
  return (
    <Notice tone="success" className="p-4"
      title={t(kind === "transactions" ? "import.importedTx" : kind === "holdings" ? "import.importedHoldings" : "import.importedPurchases", { count })}
      action={<Button variant="ghost" size="icon" className="-mr-1 -mt-1 h-10 w-10 shrink-0" aria-label={t("common.close")} onClick={onClose}><X /></Button>}>
      {lines.map((line) => <p key={String(line)}>{line}</p>)}
      {sorting === "running" && <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t("import.categorizing")}</p>}
      <Button asChild variant="outline" className="mt-2">
        {kind === "transactions" ? <Link to={`/accounts?${query}`}>{t("import.seeTransactions")}</Link> : <Link to="/portfolio">{t("import.seePortfolio")}</Link>}
      </Button>
    </Notice>
  );
}
