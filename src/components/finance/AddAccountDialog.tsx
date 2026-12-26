import { useState, type FormEvent } from "react";
import { CreditCard, Landmark, Loader2, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { CurrencySelect } from "@/components/finance/CurrencySelect";
import { Notice } from "@/components/finance/Notice";
import { NumberInput } from "@/components/finance/NumberInput";
import { Field } from "@/components/finance/ui";
import { emptyAccount, newAccountCall, newAccountErrors, type NewAccount, type NewAccountKind } from "@/lib/accounts";
import { finance, useFinance, useRefreshFinance, type ApiError } from "@/lib/api";
import type { Account } from "@/lib/finance-types";
import { invalidProps } from "@/lib/validate";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

const KINDS = [
  { kind: "bank", icon: Landmark, label: "accounts.kindBank" },
  { kind: "credit_card", icon: CreditCard, label: "accounts.creditCard" },
  { kind: "cash", icon: Wallet, label: "accounts.kindCash" },
] as const;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What is chosen at first. */
  kind?: NewAccountKind;
  /** After saving, with the account's id. */
  onAdded?: (id: number) => void;
}

/** Add a bank account or a card by hand, or say how much cash there is: a name and today's balance. Needs no AI key and no file. */
export function AddAccountDialog({ open, onOpenChange, ...form }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent><AddAccountForm {...form} close={() => onOpenChange(false)} /></DialogContent>
    </Dialog>
  );
}

function AddAccountForm({ kind = "bank", onAdded, close }: Pick<Props, "kind" | "onAdded"> & { close: () => void }) {
  const cash = useFinance<{ items: Account[] }>("accounts.list").data?.items.find((a) => a.kind === "manual");
  const [form, setForm] = useState<NewAccount>(emptyAccount(kind));
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const refresh = useRefreshFinance();
  const { toast } = useToast();

  const set = (change: Partial<NewAccount>) => { setForm((f) => ({ ...f, ...change })); setFailed(null); };
  const errors = newAccountErrors(form);
  const taken = failed?.code === "account_exists" ? failed.message : undefined;
  const nameErr = (tried ? errors.name : undefined) ?? taken;
  const balanceErr = tried || form.balance.trim() ? errors.balance : undefined;
  const isCash = form.kind === "cash";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (errors.name || errors.balance) { document.getElementById(errors.name ? "acc-name" : "acc-balance")?.focus(); return; }
    if (saving || (isCash && !cash)) return;
    setSaving(true);
    setFailed(null);
    try {
      const saved = await finance<{ id?: number }>(...newAccountCall(form, cash));
      await refresh();
      toast({ title: t(isCash ? "accounts.balanceSaved" : "accounts.added") });
      close();
      onAdded?.(isCash ? cash!.id : Number(saved.id));
    } catch (err) {
      setFailed(err as ApiError);
      setSaving(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("accounts.addAccount")}</DialogTitle>
        <DialogDescription>{t("accounts.addAccountText")}</DialogDescription>
      </DialogHeader>
      <form id="add-account" className="grid gap-3" noValidate onSubmit={submit}>
        <fieldset>
          <legend className="sr-only">{t("accounts.kind")}</legend>
          <div className="grid grid-cols-3 gap-1 rounded-md bg-secondary p-1">
            {KINDS.map(({ kind: value, icon: Icon, label }) => (
              <label key={value} className={cn(
                "flex cursor-pointer flex-col items-center gap-1 rounded-sm px-1 py-2 text-center text-xs font-semibold transition-colors sm:text-sm",
                "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                form.kind === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}>
                <input type="radio" name="acc-kind" value={value} className="sr-only" checked={form.kind === value} onChange={() => set({ kind: value })} />
                <Icon className="h-5 w-5" aria-hidden />
                {t(label)}
              </label>
            ))}
          </div>
        </fieldset>
        {!isCash && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="acc-name" label={t("accounts.nameLabel")} required error={nameErr}>
              <Input id="acc-name" value={form.name} maxLength={80} placeholder={t(form.kind === "bank" ? "accounts.nameExample" : "accounts.cardExample")}
                {...invalidProps("acc-name", nameErr)} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            <Field id="acc-bank" label={t("accounts.bankOptional")}>
              <Input id="acc-bank" value={form.bank} maxLength={60} onChange={(e) => set({ bank: e.target.value })} />
            </Field>
          </div>
        )}
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <Field id="acc-balance" label={t(isCash ? "accounts.cashNow" : form.kind === "bank" ? "accounts.balanceToday" : "accounts.owedToday")} required={isCash} error={balanceErr}
            hint={isCash ? undefined : t(form.kind === "bank" ? "accounts.balanceLater" : "accounts.owedHint")}>
            <NumberInput id="acc-balance" signed={form.kind === "bank"} value={form.balance} {...invalidProps("acc-balance", balanceErr)} onChange={(e) => set({ balance: e.target.value })} />
          </Field>
          <Field id="acc-currency" label={t("plan.currency")}>
            {isCash ? <Input id="acc-currency" value={cash?.currency ?? "EUR"} disabled /> : <CurrencySelect id="acc-currency" value={form.currency} onChange={(e) => set({ currency: e.target.value })} />}
          </Field>
        </div>
        {failed && !taken && <Notice tone="error" title={t("accounts.notAdded")}>{failed.message}</Notice>}
      </form>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>{t("common.cancel")}</Button>
        <Button type="submit" form="add-account" disabled={saving}>{saving && <Loader2 className="animate-spin" />}{t(isCash ? "common.save" : "accounts.addAccount")}</Button>
      </DialogFooter>
    </>
  );
}
