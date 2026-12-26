import { useEffect, useState, type FormEvent } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { ConfirmAction, Field, NativeSelect } from "@/components/finance/ui";
import { CategoryOptions } from "@/components/finance/CategoryOptions";
import { Notice } from "@/components/finance/Notice";
import { NumberInput } from "@/components/finance/NumberInput";
import { finance, useFinanceMutation } from "@/lib/api";
import type { Account, Category, Transaction } from "@/lib/finance-types";
import { formatDate, formatMoney, MASK, todayIso, valuesHidden } from "@/lib/format";
import { accountName, changed, formErrors, formOf, kindOf, newForm, newTransaction, turn, type TxForm } from "@/lib/transactions";
import { invalidProps, numText } from "@/lib/validate";
import { displayName } from "@/lib/seed-names";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

interface Props {
  /** The transaction to correct or delete; without one the dialog adds a new one. */
  tx?: Transaction;
  accounts: Account[];
  categories: Category[];
  /** Where a new one goes at first (an account's id). */
  account?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Add a transaction by hand, or correct or delete one of any account. */
export function TransactionDialog({ open, onOpenChange, ...props }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent><TransactionForm {...props} close={() => onOpenChange(false)} /></DialogContent>
    </Dialog>
  );
}

/** What the bank sent for the fields the user changed. */
type BankValues = Partial<Pick<Transaction, "booked_at" | "amount" | "description" | "counterparty">>;

function TransactionForm({ tx, accounts, categories, account, close }: Omit<Props, "open" | "onOpenChange"> & { close: () => void }) {
  // Cash, and accounts that were imported or added by hand; a connected account gets its transactions from the bank.
  const own = accounts.filter((a) => a.balance_editable && !a.is_hidden);
  const [form, setForm] = useState<TxForm>(() =>
    tx ? formOf(tx) : newForm(own.some((a) => String(a.id) === account) ? account! : String((own.find((a) => a.kind === "manual") ?? own[0])?.id ?? "")));
  const [tried, setTried] = useState(false);
  const [bank, setBank] = useState<BankValues>({});
  const save = useFinanceMutation(tx ? "transactions.update" : "transactions.add");
  const del = useFinanceMutation("transactions.delete");
  const { toast } = useToast();

  const set = (change: Partial<TxForm>) => setForm((f) => ({ ...f, ...change }));
  const errors = formErrors(form, tx);
  // An empty field is only called missing once the user tried to save.
  const shown = { ...errors, amount: tried || form.amount.trim() ? errors.amount : undefined, description: tried ? errors.description : undefined };
  const currency = tx?.currency ?? own.find((a) => String(a.id) === form.account)?.currency ?? "EUR";
  const chosen = kindOf(form.category, categories);
  const changes = tx ? changed(tx, form) : null;
  const busy = save.isPending || del.isPending;
  const failed = save.error ?? del.error;

  // Changes nothing: the answer holds what the bank sent for the fields the user has changed.
  const editedId = tx?.edited?.length ? tx.id : null;
  useEffect(() => {
    if (!editedId) return;
    let live = true;
    finance<{ item: { bank_values: BankValues | null } }>("transactions.update", { id: editedId })
      .then((r) => { if (live) setBank(r.item.bank_values ?? {}); }).catch(() => undefined);
    return () => { live = false; };
  }, [editedId]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    const wrong = Object.keys(errors)[0];
    if (wrong) { document.getElementById(wrong === "side" ? "tx-side-out" : `tx-${wrong}`)?.focus(); return; }
    if (busy) return;
    if (changes && !Object.keys(changes).length) { close(); return; }
    save.mutate(tx ? { id: tx.id, ...changes } : newTransaction(form), {
      onSuccess: () => { toast({ title: t(tx ? "accounts.txSaved" : "accounts.txAdded") }); close(); },
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t(tx ? "accounts.txTitle" : "accounts.addTx")}</DialogTitle>
        <DialogDescription>
          {tx ? `${accountName({ platform: tx.platform, name: tx.account_name })}${tx.is_pending ? ` (${t("accounts.pending")})` : ""}` : t("accounts.manualTxText")}
        </DialogDescription>
      </DialogHeader>
      <form id="tx-form" className="grid gap-3" noValidate onSubmit={submit}>
        {!tx && own.length > 1 && (
          <Field id="tx-account" label={t("accounts.account")}>
            <NativeSelect id="tx-account" value={form.account} onChange={(e) => set({ account: e.target.value })}>
              {own.map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
            </NativeSelect>
          </Field>
        )}
        <fieldset aria-describedby={shown.side ? "tx-side-error" : undefined}>
          <legend className="mb-1.5 text-sm font-medium">{t(tx?.direction_unknown ? "accounts.inOrOut" : "accounts.kind")}</legend>
          <div className="grid grid-cols-2 gap-1 rounded-md bg-secondary p-1">
            {(["out", "in"] as const).map((side) => (
              <label key={side} className={cn(
                "flex h-10 cursor-pointer items-center justify-center rounded-sm px-2 text-center text-sm font-medium transition-colors sm:h-9",
                "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                form.side === side ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}>
                <input type="radio" id={`tx-side-${side}`} name="tx-side" className="sr-only" checked={form.side === side} onChange={() => setForm((f) => turn(f, side, categories))} />
                {t(side === "out" ? "accounts.moneyOut" : "accounts.moneyIn")}
              </label>
            ))}
          </div>
          {shown.side && <p id="tx-side-error" className="mt-1.5 text-xs text-destructive">{shown.side}</p>}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="tx-amount" label={t("accounts.amountIn", { currency })} required={!tx} error={shown.amount} hint={tx && valuesHidden() ? t("accounts.amountHidden") : undefined}>
            <NumberInput id="tx-amount" value={form.amount} placeholder={tx && valuesHidden() ? MASK : undefined}
              {...invalidProps("tx-amount", shown.amount)} onChange={(e) => set({ amount: e.target.value })} />
            <FromBank value={bankAmount(bank.amount, tx, currency)}
              onUse={() => set({ amount: numText(Math.abs(Number(bank.amount))), ...(Number(bank.amount) < 0 ? { side: "out" as const } : {}) })} />
          </Field>
          <Field id="tx-day" label={t("accounts.date")} error={shown.day}>
            <Input id="tx-day" type="date" value={form.day} min="1900-01-01" max={tx && tx.booked_at > todayIso() ? tx.booked_at : todayIso()}
              {...invalidProps("tx-day", shown.day)} onChange={(e) => set({ day: e.target.value })} />
            <FromBank value={bank.booked_at && formatDate(bank.booked_at)} onUse={() => set({ day: bank.booked_at!.slice(0, 10) })} />
          </Field>
        </div>
        <Field id="tx-description" label={t("accounts.description")} required={!tx} error={shown.description}>
          <Input id="tx-description" value={form.description} maxLength={tx ? 500 : 300} {...invalidProps("tx-description", shown.description)} onChange={(e) => set({ description: e.target.value })} />
          <FromBank value={"description" in bank ? bank.description || t("accounts.noDescription") : undefined} onUse={() => set({ description: bank.description ?? "" })} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="tx-payee" label={t("accounts.payee")}>
            <Input id="tx-payee" value={form.payee} maxLength={200} onChange={(e) => set({ payee: e.target.value })} />
            <FromBank value={"counterparty" in bank ? bank.counterparty || t("common.none") : undefined} onUse={() => set({ payee: bank.counterparty ?? "" })} />
          </Field>
          <Field id="tx-category" label={t("accounts.category")} hint={form.side === "in" && chosen === "expense" ? t("accounts.refundHint") : undefined}>
            <NativeSelect id="tx-category" value={form.category} onChange={(e) => set({ category: e.target.value })}>
              <option value="">{t("accounts.noCategory")}</option>
              <CategoryOptions categories={categories} first={form.side === "in" ? "income" : "expense"} chosen={form.category} />
            </NativeSelect>
          </Field>
        </div>
        <Field id="tx-note" label={t("portfolio.note")}>
          <Input id="tx-note" value={form.note} maxLength={500} onChange={(e) => set({ note: e.target.value })} />
        </Field>
        {tx?.transfer_peer_id && changes && ("amount" in changes || "booked_at" in changes) && (
          <Notice tone="info">{t("accounts.endsTransfer", { account: displayName(tx.transfer_account_name ?? "") })}</Notice>
        )}
        {failed && <Notice tone="error" title={t(del.error ? "accounts.txNotDeleted" : tx ? "accounts.txNotSaved" : "accounts.txNotAdded")}>{failed.message}</Notice>}
      </form>
      <DialogFooter>
        {tx && (
          <ConfirmAction
            trigger={<Button type="button" variant="ghost" className="text-destructive hover:text-destructive sm:mr-auto" disabled={busy}>{del.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />} {t("common.delete")}</Button>}
            title={t("accounts.txDeleteTitle")} confirmLabel={t("common.delete")}
            description={[
              t("accounts.txDeleteText", { name: tx.counterparty || tx.description || t("accounts.noDescription"), date: formatDate(tx.booked_at), amount: formatMoney(tx.amount, tx.currency) }),
              tx.provider !== "manual" && tx.provider !== "import" ? t("accounts.txDeleteSynced") : "",
            ].join(" ").trim()}
            onConfirm={() => del.mutate({ id: tx.id }, { onSuccess: () => { toast({ title: t("accounts.txDeleted") }); close(); } })} />
        )}
        <Button type="button" variant="outline" onClick={close}>{t("common.cancel")}</Button>
        <Button type="submit" form="tx-form" disabled={busy}>{save.isPending && <Loader2 className="animate-spin" />}{t(tx ? "common.save" : "accounts.addTx")}</Button>
      </DialogFooter>
    </>
  );
}

/** Not shown while amounts are hidden, nor when only the side was the user's answer (the bank hadn't said it). */
function bankAmount(amount: number | undefined, tx: Transaction | undefined, currency: string): string | undefined {
  if (amount === undefined || !tx || valuesHidden() || Number(amount) === Math.abs(tx.amount)) return undefined;
  return formatMoney(amount, currency);
}

/** Under a field the user has changed: what the bank sent, and the way back to it. */
function FromBank({ value, onUse }: { value?: string; onUse: () => void }) {
  if (!value) return null;
  return (
    <p className="mt-1 text-xs text-muted-foreground">
      <span className="break-words">{t("accounts.bankSent", { value })}</span>{" "}
      <button type="button" className="rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onUse}>{t("accounts.bankUse")}</button>
    </p>
  );
}
