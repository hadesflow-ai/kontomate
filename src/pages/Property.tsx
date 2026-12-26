import { useState } from "react";
import { Building2, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinanceMutation } from "@/lib/api";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, Field, NativeSelect } from "@/components/finance/ui";
import { CostTracker, type ItemDialogProps, type TrackerConfig } from "@/components/finance/CostTracker";
import { amountError, invalidProps, numText, parseNum } from "@/lib/validate";
import { t, type MessageKey } from "@/i18n";

const USAGES = ["home", "rented", "rental", "other"] as const;
const usageLabel = (u: unknown) => t(`property.usage.${USAGES.includes(u as never) ? u : "other"}` as MessageKey);

/** Property: the home and other properties, their monthly costs (rent or mortgage, utilities, fees, tax…), rent received and reminders. */
const CONFIG: TrackerConfig = {
  ns: "property",
  api: "properties",
  idKey: "property_id",
  kinds: ["rent", "mortgage", "electricity", "water", "heating", "gas", "internet", "fees", "tax", "insurance", "repair", "furnishing", "cleaning", "other", "rent_income"],
  incomeKinds: ["rent_income"],
  defaultCostKind: "electricity",
  defaultReminder: { kind: "tax", every_months: 12 },
  icon: Building2,
  describe: (p) => [usageLabel(p.usage), p.address].filter(Boolean).join(", "),
  ItemDialog: PropertyDialog,
};

const Property = () => <CostTracker cfg={CONFIG} />;

function PropertyDialog({ item: p, onClose, onSaved }: ItemDialogProps) {
  const [f, setF] = useState({
    name: p.name ?? "", usage: String(p.usage ?? "home"), address: String(p.address ?? ""),
    monthly_budget: p.monthly_budget != null ? numText(Number(p.monthly_budget)) : "", currency: p.currency ?? "EUR",
    is_default: p.is_default ?? false, is_active: p.is_active ?? true,
  });
  const save = useFinanceMutation<{ item: { id: number } }>("properties.upsert");
  const del = useFinanceMutation("properties.delete");
  const { toast } = useToast();
  const num = parseNum;
  const budgetErr = amountError(f.monthly_budget);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{p.id ? t("property.editItem", { name: p.name ?? "" }) : t("property.addItem")}</DialogTitle>
          <DialogDescription>{t("property.itemDialogText")}</DialogDescription>
        </DialogHeader>
        <form id="property-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (budgetErr) return;
          save.mutate({
            id: p.id, name: f.name.trim(), usage: f.usage, address: f.address.trim() || null,
            monthly_budget: f.monthly_budget.trim() ? num(f.monthly_budget) : null,
            currency: f.currency, is_default: f.is_default, is_active: f.is_active,
          }, {
            onSuccess: (r) => { toast({ title: t("plan.changesSaved") }); onSaved(r.item.id); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="pr-name" label={t("plan.name")} required>
            <Input id="pr-name" value={f.name} maxLength={60} placeholder={t("property.namePh")} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </Field>
          <Field id="pr-usage" label={t("property.usageLabel")} hint={t(`property.usageHint.${f.usage}` as MessageKey)}>
            <NativeSelect id="pr-usage" value={f.usage} onChange={(e) => setF({ ...f, usage: e.target.value })}>
              {USAGES.map((u) => <option key={u} value={u}>{usageLabel(u)}</option>)}
            </NativeSelect>
          </Field>
          <Field id="pr-address" label={t("property.address")}>
            <Input id="pr-address" value={f.address} maxLength={200} onChange={(e) => setF({ ...f, address: e.target.value })} />
          </Field>
          <Field id="pr-budget" label={t("property.monthlyBudget")} hint={t("property.monthlyBudgetHint")} error={budgetErr}>
            <NumberInput id="pr-budget" value={f.monthly_budget} {...invalidProps("pr-budget", budgetErr)} onChange={(e) => setF({ ...f, monthly_budget: e.target.value })} />
          </Field>
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_default} onCheckedChange={(v) => setF({ ...f, is_default: v })} aria-label={t("property.isDefault")} /> {t("property.isDefault")}</label>
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_active} onCheckedChange={(v) => setF({ ...f, is_active: v })} aria-label={t("property.active")} /> {t("property.active")}</label>
        </form>
        <DialogFooter className="gap-2">
          {p.id && (
            <ConfirmAction trigger={<Button variant="ghost" className="text-destructive sm:mr-auto"><Trash2 /> {t("common.delete")}</Button>}
              title={t("property.deleteItem", { name: p.name ?? "" })} description={t("property.deleteItemText")} confirmLabel={t("common.delete")}
              onConfirm={() => del.mutate({ id: p.id }, { onSuccess: () => { toast({ title: t("property.itemDeleted") }); onClose(); } })} />
          )}
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="property-form" disabled={!f.name.trim() || !!budgetErr || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{p.id ? t("plan.saveChanges") : t("property.addItem")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Property;
