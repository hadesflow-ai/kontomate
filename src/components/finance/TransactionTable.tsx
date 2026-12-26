import type { MouseEvent } from "react";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { Money, NativeSelect } from "@/components/finance/ui";
import { CategoryOptions } from "@/components/finance/CategoryOptions";
import { useFinanceMutation } from "@/lib/api";
import type { Category, Transaction } from "@/lib/finance-types";
import { formatDate, formatEur, maskAmounts } from "@/lib/format";
import { displayName } from "@/lib/seed-names";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

const nameOf = (tx: Transaction) => maskAmounts(tx.counterparty || tx.description || t("accounts.noDescription"));

/** The transactions: a table on a computer, short cards on a phone. A row opens its transaction (onOpen). */
export function TransactionTable({ items, categories, onOpen }: { items: Transaction[]; categories: Category[]; onOpen: (tx: Transaction) => void }) {
  // The whole row can be clicked; the keyboard uses the name. What has its own action, and selecting text, doesn't open it.
  const rowProps = (tx: Transaction) => ({
    className: "cursor-pointer transition-colors hover:bg-secondary/40",
    onClick: (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest("button, select, label, a") || window.getSelection()?.toString()) return;
      onOpen(tx);
    },
  });
  return (
    <>
      <ul className="divide-y divide-border/60 lg:hidden">
        {items.map((tx) => {
          const row = rowProps(tx);
          return (
            <li key={tx.id} {...row} className={cn(row.className, "px-4 py-3 sm:px-5")}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Name tx={tx} onOpen={onOpen} />
                  <p className="truncate text-xs text-muted-foreground"><span className="stat-number">{formatDate(tx.booked_at)}</span>{" · "}<Details tx={tx} /></p>
                  <Marks tx={tx} />
                </div>
                <Amount tx={tx} />
              </div>
              <div className="mt-2 flex items-center gap-2">
                <CategoryChip tx={tx} categories={categories} />
                {tx.category_source === "ai" && <span className="min-w-0 truncate text-[11px] text-muted-foreground">{t("accounts.byAssistant")}</span>}
              </div>
              <TransferNote tx={tx} />
              <InOrOut tx={tx} />
            </li>
          );
        })}
      </ul>
      <div className="relative hidden overflow-x-auto modern-scrollbar lg:block">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-muted-foreground">
              <th scope="col" className="px-4 py-2.5 font-medium sm:px-5">{t("accounts.date")}</th>
              <th scope="col" className="px-2 py-2.5 font-medium">{t("accounts.description")}</th>
              <th scope="col" className="px-2 py-2.5 font-medium">{t("accounts.category")}</th>
              <th scope="col" className="px-4 py-2.5 text-right font-medium sm:px-5">{t("accounts.amount")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((tx) => {
              const row = rowProps(tx);
              return (
                <tr key={tx.id} {...row} className={cn(row.className, "border-b border-border/60 last:border-0")}>
                  <td className="whitespace-nowrap px-4 py-2.5 align-top text-muted-foreground sm:px-5"><span className="stat-number">{formatDate(tx.booked_at)}</span></td>
                  <td className="max-w-[22rem] px-2 py-2.5 align-top">
                    <Name tx={tx} onOpen={onOpen} />
                    <p className="truncate text-xs text-muted-foreground"><Details tx={tx} /></p>
                    <Marks tx={tx} />
                    <InOrOut tx={tx} />
                  </td>
                  <td className="px-2 py-2 align-top">
                    <CategorySelect tx={tx} categories={categories} className={cn("h-9 w-52", !tx.category_id && "text-muted-foreground")} />
                    {tx.category_source === "ai" && <p className="mt-0.5 text-[11px] text-muted-foreground">{t("accounts.byAssistant")}</p>}
                    <TransferNote tx={tx} />
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 align-top sm:px-5"><Amount tx={tx} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Name({ tx, onOpen }: { tx: Transaction; onOpen: (tx: Transaction) => void }) {
  return (
    <button type="button" aria-haspopup="dialog" onClick={() => onOpen(tx)}
      className="block max-w-full truncate rounded-sm text-left text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {nameOf(tx)}
    </button>
  );
}

const Details = ({ tx }: { tx: Transaction }) => <>{tx.counterparty && tx.description ? `${maskAmounts(tx.description)}, ` : ""}{displayName(tx.account_name)}</>;

/** The user's note, and what is special about the row. */
function Marks({ tx }: { tx: Transaction }) {
  return (
    <>
      {tx.note && <p className="mt-0.5 line-clamp-2 text-xs">{maskAmounts(tx.note)}</p>}
      {(tx.is_pending || !!tx.edited?.length) && (
        <p className="mt-1 flex gap-1.5 text-[10px]">
          {tx.is_pending && <span className="rounded border border-warning/40 px-1 text-warning">{t("accounts.pending")}</span>}
          {!!tx.edited?.length && <span className="rounded border border-border px-1 text-muted-foreground">{t("accounts.edited")}</span>}
        </p>
      )}
    </>
  );
}

/** While the bank didn't say the direction, the amount has no sign and no colour. */
function Amount({ tx }: { tx: Transaction }) {
  const known = !tx.direction_unknown;
  return (
    <div className="shrink-0 text-right text-sm">
      <Money value={known ? tx.amount : Math.abs(tx.amount)} currency={tx.currency} className={known && tx.amount > 0 ? "text-success" : ""} sign={known} />
      {tx.currency !== "EUR" && (
        <p className="stat-number text-xs text-muted-foreground">{tx.amount_eur === null ? t("accounts.noRate") : formatEur(known ? tx.amount_eur : Math.abs(tx.amount_eur))}</p>
      )}
    </div>
  );
}

/** Changes the category at once, then offers to do the same for payments like it. */
function useCategoryChange(categories: Category[]) {
  const setCategory = useFinanceMutation<{ ok: boolean; applied_to: number }>("transactions.set_category");
  const { toast } = useToast();
  return (tx: Transaction, categoryId: string) => setCategory.mutate({ id: tx.id, category_id: categoryId || null }, {
    onSuccess: () => {
      if (!categoryId) return;
      const name = displayName(categories.find((c) => String(c.id) === categoryId)?.name);
      toast({
        title: t("accounts.categorySet", { name }), description: t("accounts.applyToAll", { category: name, label: nameOf(tx) }),
        action: (
          <ToastAction altText={t("accounts.rememberRule")} onClick={() =>
            setCategory.mutate({ id: tx.id, category_id: categoryId, create_rule: true }, {
              onSuccess: (r) => toast({ title: t("accounts.ruleSaved"), description: t("accounts.ruleApplied", { count: r.applied_to }) }),
              onError: (e) => toast({ title: t("accounts.ruleNotSaved"), description: e.message, variant: "destructive" }),
            })}>{t("accounts.remember")}</ToastAction>
        ),
      });
    },
    onError: (e) => toast({ title: t("accounts.categoryNotChanged"), description: e.message, variant: "destructive" }),
  });
}

function CategorySelect({ tx, categories, className, plain }: { tx: Transaction; categories: Category[]; className?: string; plain?: boolean }) {
  const change = useCategoryChange(categories);
  const props = {
    "aria-label": t("accounts.categoryFor", { label: nameOf(tx) }), value: tx.category_id ?? "", className,
    onChange: (e: { target: { value: string } }) => change(tx, e.target.value),
    children: (
      <>
        <option value="">{t("accounts.noCategory")}</option>
        <CategoryOptions categories={categories} first={tx.amount > 0 ? "income" : "expense"} chosen={tx.category_id} />
      </>
    ),
  };
  return plain ? <select {...props} /> : <NativeSelect {...props} />;
}

/** On a phone the category is a small chip; the select lies over it unseen, tall enough for a finger. */
function CategoryChip({ tx, categories }: { tx: Transaction; categories: Category[] }) {
  return (
    <span className={cn("relative inline-flex h-7 min-w-0 max-w-[15rem] items-center gap-1 rounded-full border px-2.5 text-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
      tx.category_id ? "border-border bg-secondary" : "border-dashed border-input text-muted-foreground")}>
      <span className="truncate" aria-hidden>{tx.category_id ? displayName(tx.category_name) : t("accounts.noCategory")}</span>
      <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
      <CategorySelect tx={tx} categories={categories} plain className="absolute -inset-y-2 inset-x-0 h-11 w-full cursor-pointer text-base opacity-0" />
    </span>
  );
}

/** Under a linked transfer: the other account, and Unlink. */
function TransferNote({ tx }: { tx: Transaction }) {
  const unlink = useFinanceMutation("transfers.unlink");
  const { toast } = useToast();
  if (!tx.transfer_peer_id) return null;
  return (
    <p className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <ArrowLeftRight className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{t(tx.amount < 0 ? "transfers.toAccount" : "transfers.fromAccount", { account: displayName(tx.transfer_account_name ?? "") })}</span>
      <button type="button" className="tap-target shrink-0 underline underline-offset-2 hover:text-foreground disabled:opacity-50" disabled={unlink.isPending}
        onClick={() => unlink.mutate({ id: tx.id }, {
          onSuccess: () => toast({ title: t("transfers.unlinked") }),
          onError: (e) => toast({ title: t("transfers.notSaved"), description: e.message, variant: "destructive" }),
        })}>{t("transfers.unlink")}</button>
    </p>
  );
}

/** The bank didn't say whether this was money in or out; until the user does, it counts as money in. */
function InOrOut({ tx }: { tx: Transaction }) {
  const update = useFinanceMutation("transactions.update");
  const { toast } = useToast();
  if (!tx.direction_unknown) return null;
  const answer = (side: 1 | -1) => update.mutate({ id: tx.id, amount: side * Math.abs(tx.amount) }, {
    onError: (e) => toast({ title: t("accounts.txNotSaved"), description: e.message, variant: "destructive" }),
  });
  return (
    <div role="group" aria-label={`${t("accounts.inOrOut")} ${nameOf(tx)}`} className="mt-2 flex flex-wrap items-center gap-2 text-xs">
      <span className="w-full font-medium sm:w-auto">{t("accounts.inOrOut")}</span>
      <Button size="sm" variant="outline" className="h-11 sm:h-8" disabled={update.isPending} onClick={() => answer(1)}><ArrowDownLeft /> {t("accounts.moneyIn")}</Button>
      <Button size="sm" variant="outline" className="h-11 sm:h-8" disabled={update.isPending} onClick={() => answer(-1)}><ArrowUpRight /> {t("accounts.moneyOut")}</Button>
    </div>
  );
}
