import { useState } from "react";
import { Car as CarIcon, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinanceMutation } from "@/lib/api";
import { NumberInput } from "@/components/finance/NumberInput";
import { ConfirmAction, Field } from "@/components/finance/ui";
import { CostTracker, type ItemDialogProps, type TrackerConfig } from "@/components/finance/CostTracker";
import { amountError, invalidProps, numText, parseNum } from "@/lib/validate";
import { t, tMaybe } from "@/i18n";

/** Car: what each car costs month by month (bank payments the categoriser marked, plus costs typed in) and its reminders. */
const CONFIG: TrackerConfig = {
  ns: "car",
  api: "vehicles",
  idKey: "vehicle_id",
  kinds: ["fuel", "insurance", "casco", "vignette", "tires", "service", "repair", "inspection", "tax", "parking", "wash", "fine", "other"],
  noReminderKinds: ["fuel"],
  defaultCostKind: "fuel",
  defaultReminder: { kind: "insurance", every_months: 3 },
  icon: CarIcon,
  describe: (c) => [c.plate, c.make_model, c.year].filter(Boolean).join(", "),
  ItemDialog: CarDialog,
  odometer: true,
};

const Car = () => <CostTracker cfg={CONFIG} />;

function CarDialog({ item: car, onClose, onSaved }: ItemDialogProps) {
  const [f, setF] = useState({
    name: car.name ?? "", plate: String(car.plate ?? ""), make_model: String(car.make_model ?? ""), year: car.year ? String(car.year) : "",
    monthly_budget: car.monthly_budget != null ? numText(Number(car.monthly_budget)) : "", currency: car.currency ?? "EUR",
    is_default: car.is_default ?? false, is_active: car.is_active ?? true,
  });
  const save = useFinanceMutation<{ item: { id: number } }>("vehicles.upsert");
  const del = useFinanceMutation("vehicles.delete");
  const { toast } = useToast();
  const yearNum = Number(f.year);
  const yearError = f.year !== "" && (!Number.isInteger(yearNum) || yearNum < 1900 || yearNum > new Date().getFullYear() + 1) ? (tMaybe("error.invalid_year") ?? "") : undefined;
  const num = parseNum;
  const budgetErr = amountError(f.monthly_budget);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{car.id ? t("car.editItem", { name: car.name ?? "" }) : t("car.addItem")}</DialogTitle>
          <DialogDescription>{t("car.itemDialogText")}</DialogDescription>
        </DialogHeader>
        <form id="car-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (yearError || budgetErr) return;
          save.mutate({
            id: car.id, name: f.name.trim(), plate: f.plate.trim() || null, make_model: f.make_model.trim() || null,
            year: f.year ? Number(f.year) : null, monthly_budget: f.monthly_budget.trim() ? num(f.monthly_budget) : null,
            currency: f.currency, is_default: f.is_default, is_active: f.is_active,
          }, {
            onSuccess: (r) => { toast({ title: t("plan.changesSaved") }); onSaved(r.item.id); onClose(); },
            onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="car-name" label={t("plan.name")} required><Input id="car-name" value={f.name} maxLength={60} placeholder="Golf" onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="car-plate" label={t("car.plate")}><Input id="car-plate" value={f.plate} maxLength={20} placeholder="CA 1234 XX" onChange={(e) => setF({ ...f, plate: e.target.value })} /></Field>
            <Field id="car-year" label={t("car.yearMade")} error={yearError}><Input id="car-year" inputMode="numeric" value={f.year} aria-invalid={!!yearError} aria-describedby={yearError ? "car-year-error" : undefined} maxLength={4} onChange={(e) => setF({ ...f, year: e.target.value.replace(/\D/g, "") })} /></Field>
          </div>
          <Field id="car-model" label={t("car.makeModel")}><Input id="car-model" value={f.make_model} maxLength={80} placeholder="VW Golf 1.6 TDI" onChange={(e) => setF({ ...f, make_model: e.target.value })} /></Field>
          <Field id="car-budget" label={t("car.monthlyBudget")} hint={t("car.monthlyBudgetHint")} error={budgetErr}>
            <NumberInput id="car-budget" value={f.monthly_budget} {...invalidProps("car-budget", budgetErr)} onChange={(e) => setF({ ...f, monthly_budget: e.target.value })} />
          </Field>
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_default} onCheckedChange={(v) => setF({ ...f, is_default: v })} aria-label={t("car.isDefault")} /> {t("car.isDefault")}</label>
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_active} onCheckedChange={(v) => setF({ ...f, is_active: v })} aria-label={t("car.active")} /> {t("car.active")}</label>
        </form>
        <DialogFooter className="gap-2">
          {car.id && (
            <ConfirmAction trigger={<Button variant="ghost" className="text-destructive sm:mr-auto"><Trash2 /> {t("common.delete")}</Button>}
              title={t("car.deleteItem", { name: car.name ?? "" })} description={t("car.deleteItemText")} confirmLabel={t("common.delete")}
              onConfirm={() => del.mutate({ id: car.id }, { onSuccess: () => { toast({ title: t("car.itemDeleted") }); onClose(); } })} />
          )}
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="car-form" disabled={!f.name.trim() || !!yearError || !!budgetErr || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{car.id ? t("plan.saveChanges") : t("car.addItem")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Car;
