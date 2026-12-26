import { useEffect, useRef, useState, type ReactNode } from "react";
import { Combine, CreditCard, Euro, HandCoins, Landmark, Loader2, MoreHorizontal, Pencil, Receipt, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { DeleteImportedAccount, MergeAccount, RenameAccount } from "@/components/finance/ImportedAccountActions";
import { Notice } from "@/components/finance/Notice";
import { NumberInput } from "@/components/finance/NumberInput";
import { Field, Money } from "@/components/finance/ui";
import { asksOwed, canBeOwed, canSwitchToEuro, isPaidAhead, knownBalance, mergeTargets } from "@/lib/accounts";
import { useFinanceMutation } from "@/lib/api";
import type { Account } from "@/lib/finance-types";
import { shownInForm } from "@/lib/query-client";
import { formatDate, formatEur, formatMoney, MASK, todayIso, valuesHidden } from "@/lib/format";
import { amountError, dateError, invalidProps, numText, parseNum } from "@/lib/validate";
import { accountLabel, displayName } from "@/lib/seed-names";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

type Asks = "rename" | "merge" | "delete" | "kind" | "owed" | "euro";

/**
 * One account. Cash and accounts that were imported or added by hand get their balance typed in; it then follows their
 * transactions from that day. A credit card shows what is owed (its balance is negative). Everything but the balance is
 * in the "⋯" menu, and what changes the account asks first.
 */
export function AccountCard({ account: a, all, onShow }: { account: Account; all: Account[]; onShow: () => void }) {
  const [asks, setAsks] = useState<Asks | null>(null);
  const [editing, setEditing] = useState(false);
  /** What was chosen in the menu happens once it has closed: a dialog then opens from the menu's button and gives the focus back to it.
   *  "Show transactions" goes on in the list instead; back on the button, the keyboard would pull the page up again. */
  const chosen = useRef<Asks | "show" | null>(null);
  const onMenuClosed = (e: Event) => {
    const choice = chosen.current;
    chosen.current = null;
    if (choice === "show") { e.preventDefault(); onShow(); } else if (choice) setAsks(choice);
  };
  const isCard = a.kind === "credit_card", imported = !!a.balance_editable && a.kind !== "manual";
  const name = displayName(a.name), currency = a.balance_currency ?? a.currency;
  const ahead = isPaidAhead(a);
  const dialog = (which: Asks) => ({ open: asks === which, onOpenChange: (open: boolean) => { if (!open) setAsks(null); } });
  const item = (which: Asks, Icon: typeof Pencil, label: string) => (
    <DropdownMenuItem className="min-h-11 gap-2.5 sm:min-h-9" onSelect={() => { chosen.current = which; }}><Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> {label}</DropdownMenuItem>
  );
  return (
    <li className="flex flex-col rounded-lg border border-border bg-background/40 p-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words font-semibold leading-snug">
            {isCard && <CreditCard className="mr-1.5 inline h-4 w-4 align-text-bottom text-muted-foreground" aria-label={t("accounts.creditCard")} />}
            {name}
          </p>
          <p className="break-words text-xs text-muted-foreground">
            {[a.platform !== a.name && displayName(a.platform), a.iban, a.provider === "enable_banking" && t("accounts.connected")].filter(Boolean).join(", ")}
          </p>
        </div>
        {/* modal={false}: no scroll lock, which made the page jump on iPhone while the menu opened and closed. */}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="-mr-2 -mt-2 h-11 w-11 shrink-0 sm:h-9 sm:w-9" aria-label={t("importHub.moreFor", { name })}><MoreHorizontal /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52" onCloseAutoFocus={onMenuClosed}>
            <DropdownMenuItem className="min-h-11 gap-2.5 sm:min-h-9" onSelect={() => { chosen.current = "show"; }}><Receipt className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> {t("accounts.showTx")}</DropdownMenuItem>
            {imported && item("rename", Pencil, t("accounts.rename"))}
            {imported && item("merge", Combine, t("accounts.merge"))}
            {canSwitchToEuro(a) && item("euro", Euro, t("accounts.toEuro"))}
            {canBeOwed(a) && item("owed", HandCoins, t("accounts.oweThis"))}
            {(a.kind === "bank" || isCard) && item("kind", isCard ? Landmark : CreditCard, t(isCard ? "accounts.markBank" : "accounts.markCard"))}
            {imported && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="min-h-11 gap-2.5 text-destructive focus:text-destructive sm:min-h-9" onSelect={() => { chosen.current = "delete"; }}><Trash2 className="h-4 w-4 shrink-0" aria-hidden /> {t("importHub.delete")}</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="mt-3">
        {isCard && a.balance !== null && <p className="text-xs text-muted-foreground">{t(ahead ? "accounts.paidAhead" : "accounts.owed")}</p>}
        <p><Money value={a.balance === null ? null : isCard ? Math.abs(a.balance) : a.balance} currency={currency} className="text-xl" /></p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {a.balance_as_of ? t("accounts.asOf", { date: formatDate(a.balance_as_of) }) : t(imported ? "accounts.noBalanceImported" : "accounts.noBalance")}
          {currency !== "EUR" && a.balance !== null && `, ${a.balance_eur === null ? t("accounts.noRate") : `≈ ${formatEur(Math.abs(a.balance_eur))}`}`}
        </p>
        {imported && a.anchor_date && <p className="text-[11px] text-muted-foreground">{t("accounts.followsImports", { date: formatDate(a.anchor_date) })}</p>}
      </div>

      {a.balance_editable && (editing ? <BalanceForm account={a} dated={imported} close={() => setEditing(false)} /> : (
        <div className="mt-auto pt-3">
          <Button variant="outline" size="sm" className="h-11 sm:h-9" onClick={() => setEditing(true)}>
            {t(isCard ? "accounts.setOwed" : imported ? "accounts.setBalance" : "accounts.changeBalance")}
          </Button>
        </div>
      ))}

      {imported && <RenameAccount account={a} {...dialog("rename")} />}
      {imported && <MergeAccount account={a} targets={mergeTargets(a, all)} {...dialog("merge")} />}
      {imported && <DeleteImportedAccount id={a.id} name={`${displayName(a.platform)} · ${accountLabel(a)}`} {...dialog("delete")} />}
      <KindDialog account={a} {...dialog("kind")} />
      <Ask {...dialog("owed")} title={t("accounts.oweTitle", { name })} text={t("accounts.oweText", knownBalance(a))}
        confirm={t("accounts.oweConfirm")} method="accounts.update" params={{ id: a.id, kind: "credit_card", owed: true }} done={t("accounts.balanceSaved")} />
      <Ask {...dialog("euro")} title={t("accounts.toEuroTitle", { name })} confirm={t("accounts.toEuro")} method="accounts.to_euro" params={{ id: a.id }} done={t("accounts.toEuroDone", { name })}
        text={`${a.balance === null ? "" : `${t("accounts.toEuroBalance", { from: formatMoney(a.balance, "BGN"), to: formatEur(a.balance_eur) })} `}${t("accounts.toEuroText")}`} />
    </li>
  );
}

/** The balance as the user reads it at the bank; on an imported or hand-added account also of an earlier day (the statement's end). */
function BalanceForm({ account: a, dated, close }: { account: Account; dated: boolean; close: () => void }) {
  const isCard = a.kind === "credit_card", name = displayName(a.name);
  const [amount, setAmount] = useState(a.balance === null || valuesHidden() ? "" : numText(isCard ? -a.balance : a.balance));
  const [day, setDay] = useState(todayIso());
  const save = useFinanceMutation("accounts.set_balance");
  const { toast } = useToast();
  const amountErr = amountError(amount, { negative: true });
  const dayErr = dated ? (day ? dateError(day, { max: todayIso() }) : t("common.fillIn")) : undefined;
  return (
    <form className="mt-3 grid gap-2" noValidate onSubmit={(e) => {
      e.preventDefault();
      if (amountErr || dayErr || !amount.trim() || save.isPending) return;
      const n = parseNum(amount);
      save.mutate({ id: a.id, amount: isCard ? -n : n, ...(dated ? { as_of: day } : {}) }, { onSuccess: () => { toast({ title: t("accounts.balanceSaved") }); close(); }, onError: shownInForm });
    }}>
      <Field id={`bal-${a.id}`} label={isCard ? t("accounts.owedFor", { name }) : t("accounts.newBalance", { name })} error={amountErr}>
        <NumberInput id={`bal-${a.id}`} signed value={amount} placeholder={valuesHidden() ? MASK : undefined} {...invalidProps(`bal-${a.id}`, amountErr)} onChange={(e) => setAmount(e.target.value)} autoFocus />
      </Field>
      {dated && (
        <Field id={`asof-${a.id}`} label={t("accounts.balanceOn")} error={dayErr}>
          <Input id={`asof-${a.id}`} type="date" min="1900-01-01" max={todayIso()} value={day} {...invalidProps(`asof-${a.id}`, dayErr)} onChange={(e) => setDay(e.target.value)} />
        </Field>
      )}
      {save.error && <Notice tone="error" title={t("accounts.balanceNotSaved")}>{save.error.message}</Notice>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="secondary" className="h-11 sm:h-9" disabled={save.isPending || !amount.trim()}>{save.isPending && <Loader2 className="animate-spin" />}{t("common.save")}</Button>
        <Button type="button" size="sm" variant="ghost" className="h-11 sm:h-9" onClick={close}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}

interface Question {
  title: string; text: string; children?: ReactNode; confirm: string; method: string; params: Record<string, unknown>; done: string;
  /** Called on confirming; false while an answer is missing. */
  ready?: () => boolean;
}

/** A question before something about the account changes; it stays open and says why when it couldn't. */
function Ask({ open, onOpenChange, ...question }: Question & { open: boolean; onOpenChange: (open: boolean) => void }) {
  // The account has changed before the dialog has faded out: until then it shows what was asked, not the opposite question.
  const asked = useRef(question);
  if (open) asked.current = question;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent><Answer {...asked.current} close={() => onOpenChange(false)} /></DialogContent>
    </Dialog>
  );
}

function Answer({ title, text, children, confirm, method, params, done, ready = () => true, close }: Question & { close: () => void }) {
  const change = useFinanceMutation(method);
  const { toast } = useToast();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{text}</DialogDescription>
      </DialogHeader>
      {children}
      {change.error && <Notice tone="error" title={t("accounts.notChanged")}>{change.error.message}</Notice>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>{t("common.cancel")}</Button>
        <Button type="button" disabled={change.isPending} onClick={() => {
          if (ready() && !change.isPending) change.mutate(params, { onSuccess: () => { toast({ title: done }); close(); }, onError: shownInForm });
        }}>{change.isPending && <Loader2 className="animate-spin" />}{confirm}</Button>
      </DialogFooter>
    </>
  );
}

/** Bank account ↔ credit card. A balance above zero may be a debt or money paid in advance, which only the user knows. */
function KindDialog({ account: a, ...dialog }: { account: Account; open: boolean; onOpenChange: (open: boolean) => void }) {
  const toCard = a.kind === "bank", question = toCard && asksOwed(a);
  const [owed, setOwed] = useState<boolean | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => { if (dialog.open) { setOwed(null); setMissing(false); } }, [dialog.open]);
  const name = displayName(a.name), amount = formatMoney(Math.abs(Number(a.balance ?? 0)), a.balance_currency ?? a.currency);
  return (
    <Ask {...dialog} title={t(toCard ? "accounts.cardTitle" : "accounts.bankTitle", { name })}
      text={t(toCard ? "accounts.cardText" : Number(a.balance ?? 0) < 0 ? "accounts.bankOverdraft" : "accounts.bankText", { amount })}
      confirm={t(toCard ? "accounts.markCardConfirm" : "accounts.markBankConfirm")} done={t(toCard ? "accounts.markedCard" : "accounts.markedBank")}
      method="accounts.update" params={{ id: a.id, kind: toCard ? "credit_card" : "bank", ...(question ? { owed } : {}) }}
      ready={() => { setMissing(question && owed === null); return !question || owed !== null; }}>
      {question && (
        <fieldset aria-describedby={missing ? `owed-${a.id}-error` : undefined}>
          <legend className="mb-2 text-sm font-medium">{t("accounts.oweQuestion", knownBalance(a))}</legend>
          <div className="grid gap-2">
            {[true, false].map((v) => (
              <label key={String(v)} className={cn("flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                owed === v ? "border-foreground/50 bg-secondary" : "border-input")}>
                <input type="radio" name={`owed-${a.id}`} className="mt-0.5 h-4 w-4 shrink-0 accent-[hsl(var(--foreground))]" checked={owed === v} onChange={() => { setOwed(v); setMissing(false); }} />
                <span><span className="block font-medium">{t(v ? "accounts.oweConfirm" : "accounts.oweNo")}</span><span className="text-muted-foreground">{t(v ? "accounts.oweYesText" : "accounts.oweNoText")}</span></span>
              </label>
            ))}
          </div>
          {missing && <p id={`owed-${a.id}-error`} role="alert" className="mt-1.5 text-xs text-destructive">{t("accounts.oweChoose")}</p>}
        </fieldset>
      )}
    </Ask>
  );
}
