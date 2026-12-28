// Property and Car: which one is shown, so that the next cost goes to the right one.
import { QueryClient } from "@tanstack/react-query";
import { Car as Icon } from "lucide-react";
import { CostTracker, type TrackerConfig } from "@/components/finance/CostTracker";
import { t } from "@/i18n";
import { activate, check, done } from "@/lib/test/setup";
import { run, words } from "./run";

await activate("en");
const ItemDialog = () => null;
const cfg = { api: "vehicles", ns: "car", idKey: "vehicle_id", kinds: ["fuel"], noReminderKinds: [], defaultCostKind: "fuel", defaultReminder: { kind: "insurance" }, icon: Icon, describe: () => "", ItemDialog } as unknown as TrackerConfig;
const car = (id: number, name: string) => ({ id, name, is_active: true, is_default: id === 1, monthly_budget: null, currency: "EUR" });
const client = new QueryClient();
const list = (...items: unknown[]) => client.setQueryData(["finance", 1, "vehicles.list", {}], { items });
list(car(1, "Golf"));
const page = run({ type: CostTracker, props: { cfg } }, client);
const shown = () => page.all().filter((e) => e.props.role === "tab" && e.props["aria-selected"]).map(words).join();
const costGoesTo = () => {
  page.all().filter((e) => words(e) === t("car.addCost"))[0].props.onClick();
  const dialog = page.find((e) => "itemId" in e.props)!;
  dialog.props.onClose();
  return dialog.props.itemId;
};

check("one car: its costs are added to it", costGoesTo() === 1, costGoesTo());
page.find((e) => words(e) === t("car.addItem"))!.props.onClick();
const dialog = page.find((e) => e.type === ItemDialog)!;
dialog.props.onSaved(2); // the server has it; the page's list follows a moment later
dialog.props.onClose();
page.all();
list(car(1, "Golf"), car(2, "Polo"));
page.refresh();
check("a new car is the one shown", shown() === "Polo", shown());
check("and the next cost is for it", costGoesTo() === 2, costGoesTo());
page.find((e) => e.props.role === "tab" && words(e) === "Golf")!.props.onClick();
check("the user can go back to the first", shown() === "Golf" && costGoesTo() === 1, shown());
page.find((e) => e.props.role === "tab" && words(e) === "Polo")!.props.onClick();
list(car(1, "Golf"));
page.refresh();
check("a deleted one leaves the first", costGoesTo() === 1, costGoesTo());

done();
