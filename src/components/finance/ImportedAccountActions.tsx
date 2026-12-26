import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { suggestedTarget } from "@/lib/accounts";
import { finance, useFinanceMutation } from "@/lib/api";
import type { Account } from "@/lib/finance-types";
import { Field, NativeSelect } from "@/components/finance/ui";
import { t } from "@/i18n";
import { accountLabel, displayName } from "@/lib/seed-names";

/** What can be done with an account that was imported or added by hand: rename, merge into another, delete. Opened from a "⋯" menu. */
interface DialogState { open: boolean; onOpenChange: (open: boolean) => void }

/** Rename an account (the owner's own name, e.g. "Current account"). */
export function RenameAccount({ account: a, open, onOpenChange: setOpen }: { account: Account } & DialogState) {
  const [name, setName] = useState(a.name);
  useEffect(() => { if (open) setName(a.name); }, [open, a.name]);
  const update = useFinanceMutation("accounts.update");
  const { toast } = useToast();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("accounts.renameTitle")}</DialogTitle>
          <DialogDescription>{displayName(a.platform)}</DialogDescription>
        </DialogHeader>
        <form id={`rename-${a.id}`} onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          update.mutate({ id: a.id, name: name.trim() }, {
            onSuccess: () => { setOpen(false); toast({ title: t("accounts.renamed") }); },
            onError: (err) => toast({ title: t("accounts.notRenamed"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id={`rename-${a.id}-name`} label={t("accounts.nameLabel")}>
            <Input id={`rename-${a.id}-name`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus />
          </Field>
        </form>
        <DialogFooter>
          <Button type="submit" form={`rename-${a.id}`} disabled={update.isPending || !name.trim()}>{update.isPending && <Loader2 className="animate-spin" />}{t("common.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Merge an imported account into another of the same currency (accounts.merge): its transactions move over, a
 * transaction the target already has (same date and amount) is not added twice, and this account goes. For statements
 * that an older import split over two names, or of an account that is connected by now. `targets`: mergeTargets().
 */
export function MergeAccount({ account: a, targets, open, onOpenChange: setOpen }: { account: Account; targets: Account[] } & DialogState) {
  const [into, setInto] = useState("");
  const first = suggestedTarget(a, targets);
  useEffect(() => { if (open) setInto(first); }, [open, first]);
  const merge = useFinanceMutation<{ moved: number; duplicates: number }>("accounts.merge");
  const { toast } = useToast();
  const label = (o: Account) => [displayName(o.platform), accountLabel(o), o.kind === "credit_card" && t("accounts.creditCard"), o.provider === "enable_banking" && t("accounts.connected")].filter(Boolean).join(" · ");
  const target = targets.find((o) => String(o.id) === into);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("accounts.mergeTitle", { name: label(a) })}</DialogTitle>
          <DialogDescription>{t("accounts.mergeText")}</DialogDescription>
        </DialogHeader>
        {targets.length ? (
          <Field id={`merge-${a.id}`} label={t("accounts.mergeInto")} hint={target?.provider === "enable_banking" ? t("accounts.mergeConnected") : undefined}>
            <NativeSelect id={`merge-${a.id}`} value={into} onChange={(e) => setInto(e.target.value)}>
              {!first && <option value="" disabled>{t("accounts.mergeChoose")}</option>}
              {targets.map((o) => <option key={o.id} value={o.id}>{label(o)} ({o.currency})</option>)}
            </NativeSelect>
          </Field>
        ) : <p className="text-sm text-muted-foreground">{t(a.currency === "BGN" ? "accounts.mergeNoneLev" : "accounts.mergeNone", { currency: a.currency })}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button disabled={!into || merge.isPending} onClick={() => merge.mutate({ from_id: a.id, into_id: Number(into) }, {
            onSuccess: (r) => { setOpen(false); toast({ title: t("accounts.merged", { moved: r.moved, duplicates: r.duplicates }) }); },
            onError: (err) => toast({ title: t("accounts.notMerged"), description: err.message, variant: "destructive" }),
          })}>{merge.isPending && <Loader2 className="animate-spin" />}{t("accounts.mergeConfirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Delete an imported account or platform with everything imported into it (accounts.delete). The dialog first
 * asks the server what would go (dry_run), so the owner sees the counts before confirming. Without `open` it
 * brings its own link.
 */
export function DeleteImportedAccount({ id, name, open: opened, onOpenChange }: { id: number; name: string } & Partial<DialogState>) {
  const [inner, setInner] = useState(false);
  const open = opened ?? inner, setOpen = onOpenChange ?? setInner;
  const [counts, setCounts] = useState<{ transactions: number; positions: number; files: number } | null>(null);
  const del = useFinanceMutation<{ transactions: number }>("accounts.delete");
  const { toast } = useToast();
  useEffect(() => {
    if (!open) return;
    setCounts(null);
    let live = true;
    finance<{ transactions: number; positions: number; files: number }>("accounts.delete", { id, dry_run: true })
      .then((r) => { if (live) setCounts(r); })
      .catch((err) => { if (live) { setOpen(false); toast({ title: t("importHub.notDone"), description: err instanceof Error ? err.message : "", variant: "destructive" }); } });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- setOpen is rebuilt each render; only open/id matter
  }, [open, id, toast]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {opened === undefined && (
        <DialogTrigger asChild>
          <button type="button" className="tap-target text-xs text-destructive underline underline-offset-2">{t("importHub.delete")}</button>
        </DialogTrigger>
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("importHub.deleteTitle", { name })}</DialogTitle>
          <DialogDescription>{t("importHub.deleteText")}</DialogDescription>
        </DialogHeader>
        <p className="text-sm" role="status">
          {counts ? t("importHub.counts", { transactions: counts.transactions, positions: counts.positions, files: counts.files }) : t("importHub.counting")}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="destructive" disabled={!counts || del.isPending} onClick={() => del.mutate({ id }, {
            onSuccess: () => { setOpen(false); toast({ title: t("importHub.deleted") }); },
            onError: (err) => toast({ title: t("importHub.notDone"), description: err.message, variant: "destructive" }),
          })}>{del.isPending && <Loader2 className="animate-spin" />}{t("importHub.delete")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
