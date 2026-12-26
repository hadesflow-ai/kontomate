import { useState } from "react";
import { PriceAttribution } from "@/components/finance/PriceAttribution";
import { Link } from "react-router";
import { useMutation } from "@tanstack/react-query";
import { Coins, FileUp, Loader2, MoreHorizontal, Pencil, PieChart, Plus, ReceiptText, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { type ApiError, finance, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import type { Holding, InvestmentIncome, Portfolio as PortfolioData, Purchase } from "@/lib/finance-types";
import { ASSET_CLASS_LABEL, formatDate, formatMoney, formatPct, formatQuantity, formatPrice } from "@/lib/format";
import { intlLocale, t } from "@/i18n";
import { assetDetail, assetTitle, isMetal } from "@/lib/asset-name";
import { displayName } from "@/lib/seed-names";
import { NumberInput } from "@/components/finance/NumberInput";
import { ChangePill, ConfirmAction, EmptyState, Field, LoadingRows, Money, NativeSelect, Page, Panel, QueryState, Stat } from "@/components/finance/ui";
import { Breakdown, SimpleBars } from "@/components/finance/charts";
import { amountError, invalidProps, numText, parseNum, quantityError } from "@/lib/validate";

const Portfolio = () => {
  const q = useFinance<PortfolioData>("portfolio.holdings");
  const income = useFinance<InvestmentIncome>("portfolio.income");

  return (
    <Page title={t("portfolio.title")} subtitle={t("portfolio.subtitle")} wide
      right={<AddAssetDialog />}>
      <QueryState query={q} loading={<LoadingRows rows={8} />}>
        {(data) => (
        <div className="space-y-4">
          {/* Tablet (sidebar open, ~500 px of content): two columns, the profit/loss across both. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 md:grid-cols-2 lg:grid-cols-3">
            <Stat label={t("portfolio.value")} value={<Money value={data.totals.value_eur} />}
              hint={data.totals.unpriced ? t("portfolio.unpriced", { count: data.totals.unpriced }) : undefined} />
            <Stat label={t("portfolio.invested")} value={<Money value={data.totals.cost_eur} />} />
            <Stat className="md:col-span-2 lg:col-span-1" label={t("portfolio.pnl")} value={<Money value={data.totals.pnl_eur} tone="auto" sign />}
              hint={data.totals.cost_eur ? formatPct((data.totals.pnl_eur / data.totals.cost_eur) * 100) : undefined} />
          </div>

          {/* One under the other at every width: beside each other the table loses its last columns. */}
          <Tabs defaultValue="class">
            <Panel title={t("portfolio.allocation")} action={(
              <TabsList>
                <TabsTrigger value="class">{t("portfolio.byClass")}</TabsTrigger>
                <TabsTrigger value="platform">{t("portfolio.byPlatform")}</TabsTrigger>
                <TabsTrigger value="currency">{t("portfolio.byCurrency")}</TabsTrigger>
              </TabsList>
            )}>
              <div className="max-w-2xl">
                <TabsContent value="class" className="mt-0"><Breakdown data={data.by_class} /></TabsContent>
                <TabsContent value="platform" className="mt-0"><Breakdown data={data.by_platform} labels={{}} /></TabsContent>
                <TabsContent value="currency" className="mt-0"><Breakdown data={data.by_currency} labels={{}} /></TabsContent>
              </div>
            </Panel>
          </Tabs>
          <Panel title={t("portfolio.assets")} description={t("portfolio.positions", { count: data.items.length })} bodyClassName="p-0">
            {data.items.length ? <HoldingsTable items={data.items} /> : (
              <EmptyState icon={PieChart} title={t("portfolio.noAssets")}
                text={t("portfolio.noAssetsText")}
                action={<Button asChild variant="outline"><Link to="/import?kind=holdings">{t("import.positionsCta")}</Link></Button>} />
            )}
          </Panel>

          <PurchasesPanel />
          <IncomePanel q={income} />
        </div>
        )}
      </QueryState>
      <PriceAttribution />
    </Page>
  );
};

/** Positions typed in by hand or read from a file belong to the user: they can be priced and removed here. */
const isOwn = (h: Holding) => h.provider === "manual" || h.provider === "import";
/** The user sets the price where there is none, and changes the ones typed by hand (a price from the feed has a 24h change). */
const canPrice = (h: Holding) => isOwn(h) && (h.unvalued !== null || h.price_source === "manual" || (h.provider === "manual" && h.change_24h_pct === null));

function HoldingsTable({ items }: { items: Holding[] }) {
  const [dialog, setDialog] = useState<{ kind: "price" | "remove"; item: Holding } | null>(null);
  const grams = (h: Holding) => (h.unit === "g" ? ` ${t("portfolio.grams")}` : "");
  const menu = (h: Holding) => isOwn(h) && (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={t("importHub.moreFor", { name: assetTitle(h.symbol) })}><MoreHorizontal /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {canPrice(h) && (
          <DropdownMenuItem className="gap-2.5 py-2" onSelect={() => setDialog({ kind: "price", item: h })}>
            <Pencil className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> {h.unvalued ? t("portfolio.addPrice") : t("portfolio.changePrice")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem className="gap-2.5 py-2 text-destructive focus:text-destructive" onSelect={() => setDialog({ kind: "remove", item: h })}>
          <Trash2 className="h-4 w-4 shrink-0" aria-hidden /> {t("portfolio.removeItem")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // Never an empty or zero value: why there is none, and what to do about it.
  const value = (h: Holding) => h.unvalued ? (
    <span className="text-xs text-muted-foreground">
      {h.unvalued === "no_rate" ? t("portfolio.noRate", { currency: h.value_currency ?? "" }) : t("portfolio.noPrice")}
      {canPrice(h) && <button type="button" className="tap-target ml-auto block font-medium text-foreground underline underline-offset-4 hover:no-underline"
        onClick={() => setDialog({ kind: "price", item: h })}>{t("portfolio.addPrice")}</button>}
    </span>
  ) : (
    <>
      <Money value={h.value_eur} />
      {h.value_currency && h.value_currency !== "EUR" && <p className="stat-number text-xs text-muted-foreground">{formatMoney(h.value, h.value_currency)}</p>}
    </>
  );
  const profit = (h: Holding) => h.pnl_eur !== null ? (
    <>
      <Money value={h.pnl_eur} tone="auto" sign />
      {h.pnl_pct !== null && <p className="stat-number text-xs text-muted-foreground">{formatPct(h.pnl_pct)}</p>}
    </>
  ) : (
    <span className="text-xs text-muted-foreground">
      {h.avg_cost === null ? t("portfolio.noCost") : h.cost_eur === null && h.cost_currency ? t("portfolio.noRate", { currency: h.cost_currency }) : "—"}
    </span>
  );
  const heading = (h: Holding) => (
    <div className="flex items-center gap-2">
      <span className="stat-number font-semibold">{assetTitle(h.symbol)}</span>
      {!isMetal(h.symbol) && <span className="rounded border border-border px-1.5 text-[11px] text-muted-foreground">{ASSET_CLASS_LABEL[h.asset_class] ?? h.asset_class}</span>}
    </div>
  );

  return (
    <>
    {/* Phones and tablets: one card per position, value and profit always on screen. */}
    <ul className="divide-y divide-border/60 lg:hidden">
      {items.map((h) => (
        <li key={h.id} className="px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {heading(h)}
              <p className="truncate text-xs text-muted-foreground">{assetDetail(h.symbol, h.name, h.platform)}</p>
            </div>
            <div className="shrink-0 text-right text-sm">
              {value(h)}
              {!h.unvalued && <div className="mt-0.5 text-xs">{profit(h)}</div>}
            </div>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="stat-number">
              {formatQuantity(h.quantity, 6)}{grams(h)}{h.price !== null && ` × ${formatPrice(h.price, h.price_currency ?? "EUR")}`}
            </span>
            <span className="flex items-center gap-1">
              {h.change_24h_pct !== null && <ChangePill pct={h.change_24h_pct} suffix={t("portfolio.h24")} className="min-w-0 px-1.5 py-0.5" />}
              {menu(h)}
            </span>
          </div>
        </li>
      ))}
    </ul>
    <div className="relative hidden overflow-x-auto modern-scrollbar lg:block">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-muted-foreground">
            <th scope="col" className="px-4 py-2.5 font-medium">{t("portfolio.asset")}</th>
            <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.quantity")}</th>
            <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.price")}</th>
            <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.valueCol")}</th>
            <th scope="col" className="hidden px-2 py-2.5 text-right font-medium xl:table-cell">{t("portfolio.profit")}</th>
            <th scope="col" className="w-14 px-2 py-2.5"><span className="sr-only">{t("portfolio.actions")}</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((h) => (
            <tr key={h.id} className="border-b border-border/60 last:border-0">
              <td className="px-4 py-2.5">
                {heading(h)}
                <p className="max-w-[18rem] truncate text-xs text-muted-foreground">{assetDetail(h.symbol, h.name, h.platform)}</p>
              </td>
              <td className="whitespace-nowrap px-2 py-2.5 text-right stat-number">{formatQuantity(h.quantity, 6)}{grams(h)}</td>
              <td className="whitespace-nowrap px-2 py-2.5 text-right">
                <span className="stat-number">{formatPrice(h.price, h.price_currency ?? "EUR")}</span>
                {h.change_24h_pct !== null && (
                  <div className="mt-1"><ChangePill pct={h.change_24h_pct} suffix={t("portfolio.h24")} className="min-w-0 px-1.5 py-0.5" /></div>
                )}
              </td>
              {/* A narrow window has no room for a profit column: it goes under the value, like on the cards. */}
              <td className="px-2 py-2.5 text-right">{value(h)}{!h.unvalued && <div className="mt-0.5 text-xs xl:hidden">{profit(h)}</div>}</td>
              <td className="hidden px-2 py-2.5 text-right xl:table-cell">{profit(h)}</td>
              <td className="px-2 py-2.5 text-right">{menu(h)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {dialog?.kind === "price" && <PriceDialog item={dialog.item} onClose={() => setDialog(null)} />}
    {dialog?.kind === "remove" && <RemoveDialog item={dialog.item} onClose={() => setDialog(null)} />}
    </>
  );
}

/** The price of one unit, typed by the user. In euros when the position's currency has no exchange rate. */
function PriceDialog({ item: h, onClose }: { item: Holding; onClose: () => void }) {
  const noRate = h.unvalued === "no_rate";
  const currency = noRate ? "EUR" : h.price_currency ?? h.cost_currency ?? "EUR";
  const [price, setPrice] = useState(h.price !== null && !noRate ? numText(h.price, "quantity") : "");
  const refresh = useRefreshFinance();
  const { toast } = useToast();
  const save = useMutation<unknown, ApiError, number>({
    mutationFn: async (value) => {
      // Marked as priced by hand: otherwise the file's price would win, and the typed one couldn't be changed later.
      if (h.provider === "import") await finance("assets.upsert", { id: h.asset_id, price_source: "manual" });
      try {
        await finance("assets.set_price", { asset_id: h.asset_id, price: value, currency });
      } catch (e) {
        // An asset a connected platform reports too: the price then belongs to this position only.
        if ((e as ApiError).code !== "asset_shared" || h.provider !== "manual") throw e;
        await finance("portfolio.manual_upsert", { id: h.id, quantity: h.quantity, avg_cost: h.avg_cost, cost_currency: h.cost_currency ?? "EUR", note: h.note, price: value, price_currency: currency });
      }
    },
    onSuccess: () => { refresh(); toast({ title: t("portfolio.priceSaved") }); onClose(); },
    onError: (e) => toast({ title: t("portfolio.priceNotSaved"), description: e.message, variant: "destructive" }),
  });
  const error = amountError(price, { positive: true, kind: "quantity" });
  const valid = price.trim() !== "" && !error;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("portfolio.priceOf", { name: assetTitle(h.symbol) })}</DialogTitle>
          <DialogDescription>{noRate ? t("portfolio.priceNoRateText", { currency: h.value_currency ?? "" }) : t("portfolio.priceText")}</DialogDescription>
        </DialogHeader>
        <form id="price-form" onSubmit={(e) => { e.preventDefault(); if (valid && !save.isPending) save.mutate(parseNum(price, "quantity")); }}>
          <Field id="pr-price" label={t("markets.priceIn", { currency })} required error={error}>
            <NumberInput id="pr-price" kind="quantity" autoFocus value={price} {...invalidProps("pr-price", error)} onChange={(e) => setPrice(e.target.value)} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="price-form" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("common.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({ item: h, onClose }: { item: Holding; onClose: () => void }) {
  const del = useFinanceMutation("portfolio.manual_delete");
  const { toast } = useToast();
  const symbol = assetTitle(h.symbol);
  return (
    <AlertDialog open onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("portfolio.removeTitle", { symbol })}</AlertDialogTitle>
          <AlertDialogDescription>{t("portfolio.removeText")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={del.isPending} className="bg-destructive text-destructive-foreground hover:brightness-110"
            onClick={(e) => {
              e.preventDefault(); // stays open until the answer is there
              del.mutate({ id: h.id }, {
                onSuccess: () => { toast({ title: t("portfolio.removed", { symbol }) }); onClose(); },
                onError: (err) => toast({ title: t("portfolio.notRemoved"), description: err.message, variant: "destructive" }),
              });
            }}>
            {del.isPending && <Loader2 className="h-4 w-4 animate-spin" />} {t("portfolio.removeConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Every bought lot (Tavex orders, purchases typed in by hand, "done" months) with the price paid. */
function PurchasesPanel() {
  const q = useFinance<{ items: Purchase[] }>("portfolio.purchases");
  const del = useFinanceMutation("portfolio.delete_purchase");
  const { toast } = useToast();
  const unitLabel = (p: Purchase) => (p.unit === "g" ? ` ${t("portfolio.grams")}` : "");
  return (
    <Panel title={t("portfolio.purchases")} description={t("portfolio.purchasesText")} bodyClassName={q.data?.items.length ? "p-0" : undefined}
      action={<Button asChild size="sm" variant="outline"><Link to="/import?kind=purchases"><Plus /> {t("portfolio.addPurchases")}</Link></Button>}>
      <QueryState query={q} loading={<LoadingRows rows={3} />} isEmpty={(d) => !d.items.length} empty={(
        <EmptyState icon={ReceiptText} title={t("portfolio.noPurchases")} text={t("portfolio.noPurchasesText")}
          action={<Button asChild variant="outline"><Link to="/import?kind=purchases"><FileUp /> {t("portfolio.addPurchases")}</Link></Button>} />
      )}>
        {({ items }) => (
        <>
        {/* Phones: one card per lot, what was paid always on screen. */}
        <ul className="divide-y divide-border/60 lg:hidden">
          {items.map((p) => (
            <li key={p.id} className="flex items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm"><span className="stat-number font-semibold">{assetTitle(p.symbol)}</span>
                  <span className="stat-number text-muted-foreground"> · {formatQuantity(p.quantity, 6)}{unitLabel(p)}</span></p>
                <p className="truncate text-xs text-muted-foreground">
                  <span className="stat-number">{formatDate(p.bought_at)}</span> · {displayName(p.platform)}, {p.ref ? t("portfolio.orderRef", { ref: p.ref }) : t(p.source === "tick" ? "portfolio.fromTick" : "portfolio.byHand")}
                </p>
              </div>
              <div className="flex shrink-0 items-start gap-1">
                <div className="text-right text-sm">
                  <Money value={p.total} currency={p.currency} />
                  <p className="text-xs"><Money value={p.unit_price} currency={p.currency} className="text-muted-foreground" /></p>
                </div>
                <ConfirmAction
                  trigger={<Button variant="ghost" size="icon" aria-label={t("portfolio.deletePurchase", { date: formatDate(p.bought_at) })}><Trash2 className="h-4 w-4" /></Button>}
                  title={t("portfolio.deletePurchaseTitle")} description={t("portfolio.deletePurchaseText")}
                  confirmLabel={t("common.delete")} pending={del.isPending}
                  onConfirm={() => del.mutate({ id: p.id }, {
                    onSuccess: () => toast({ title: t("portfolio.purchaseDeleted") }),
                    onError: (e) => toast({ title: t("portfolio.notRemoved"), description: e.message, variant: "destructive" }),
                  })} />
              </div>
            </li>
          ))}
        </ul>
        <div className="relative hidden overflow-x-auto modern-scrollbar lg:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th scope="col" className="px-4 py-2.5 font-medium">{t("accounts.date")}</th>
                <th scope="col" className="px-2 py-2.5 font-medium">{t("portfolio.asset")}</th>
                <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.quantity")}</th>
                <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.paid")}</th>
                <th scope="col" className="px-2 py-2.5 text-right font-medium">{t("portfolio.paidPerUnit")}</th>
                <th scope="col" className="w-10 px-2 py-2.5"><span className="sr-only">{t("portfolio.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id} className="border-b border-border/60 last:border-0">
                  <td className="whitespace-nowrap px-4 py-2.5">{formatDate(p.bought_at)}</td>
                  <td className="px-2 py-2.5">
                    <span className="stat-number font-semibold">{assetTitle(p.symbol)}</span>
                    <p className="max-w-[16rem] truncate text-xs text-muted-foreground">
                      {displayName(p.platform)}, {p.ref ? t("portfolio.orderRef", { ref: p.ref }) : t(p.source === "tick" ? "portfolio.fromTick" : "portfolio.byHand")}
                    </p>
                  </td>
                  <td className="px-2 py-2.5 text-right stat-number">{formatQuantity(p.quantity, 6)}{unitLabel(p)}</td>
                  <td className="px-2 py-2.5 text-right"><Money value={p.total} currency={p.currency} /></td>
                  <td className="px-2 py-2.5 text-right"><Money value={p.unit_price} currency={p.currency} className="text-muted-foreground" /></td>
                  <td className="px-2 py-2.5 text-right">
                    <ConfirmAction
                      trigger={<Button variant="ghost" size="icon" aria-label={t("portfolio.deletePurchase", { date: formatDate(p.bought_at) })}><Trash2 className="h-4 w-4" /></Button>}
                      title={t("portfolio.deletePurchaseTitle")} description={t("portfolio.deletePurchaseText")}
                      confirmLabel={t("common.delete")} pending={del.isPending}
                      onConfirm={() => del.mutate({ id: p.id }, {
                        onSuccess: () => toast({ title: t("portfolio.purchaseDeleted") }),
                        onError: (e) => toast({ title: t("portfolio.notRemoved"), description: e.message, variant: "destructive" }),
                      })} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
        )}
      </QueryState>
    </Panel>
  );
}

/** "2026-07" → "Jul 26" */
const shortMonth = (period: string) => new Date(`${period}-01T00:00:00`).toLocaleDateString(intlLocale(), { month: "short", year: "2-digit" });

function IncomePanel({ q }: { q: ReturnType<typeof useFinance<InvestmentIncome>> }) {
  return (
    <Panel title={t("portfolio.income")} description={t("portfolio.last12")}>
      <QueryState query={q} loading={<LoadingRows rows={3} />} isEmpty={(d) => !d.items.length} empty={(
        <EmptyState icon={Coins} title={t("portfolio.noIncome")} text={t("portfolio.noIncomeText")}
          action={<Button asChild variant="outline"><Link to="/import?kind=holdings">{t("import.positionsCta")}</Link></Button>} />
      )}>
        {(data) => (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div>
            <p className="text-sm text-muted-foreground">{t("common.total")}</p>
            <Money value={data.total_eur} className="text-2xl" />
            <div className="mt-4">
              <SimpleBars label={t("portfolio.incomeByMonth")} data={data.by_month.map((m) => ({ label: shortMonth(m.period), value: m.amount_eur }))} />
            </div>
          </div>
          <div className="max-h-80 overflow-y-auto modern-scrollbar">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border text-left text-muted-foreground">
                <th scope="col" className="py-2 font-medium">{t("accounts.date")}</th><th scope="col" className="py-2 font-medium">{t("portfolio.asset")}</th><th scope="col" className="py-2 text-right font-medium">{t("accounts.amount")}</th>
              </tr></thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id} className="border-b border-border/60">
                    <td className="py-2 stat-number text-muted-foreground">{formatDate(i.paid_at)}</td>
                    <td className="py-2">{i.symbol ? assetTitle(i.symbol) : "—"} <span className="text-xs text-muted-foreground">{i.kind === "interest" ? t("portfolio.interest") : t("portfolio.dividend")}, {displayName(i.platform)}</span></td>
                    <td className="py-2 text-right">{i.amount_eur === null ? <Money value={i.amount} currency={i.currency} /> : <Money value={i.amount_eur} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        )}
      </QueryState>
    </Panel>
  );
}

// Metal names match the DB seeds (shown translated through displayName).
const PRESETS: Record<string, { asset_class: string; price_source: string; symbol?: string; price_symbol?: string; name?: string; unit?: string }> = {
  gold: { asset_class: "gold", price_source: "metals", symbol: "XAU", price_symbol: "XAU", name: "Злато (грам)", unit: "g" },
  silver: { asset_class: "silver", price_source: "metals", symbol: "XAG", price_symbol: "XAG", name: "Сребро (грам)", unit: "g" },
  crypto: { asset_class: "crypto", price_source: "coingecko" },
  // No feed for these: the price is the one the user types, or the one a connected platform reports.
  stock: { asset_class: "stock", price_source: "manual" },
  etf: { asset_class: "etf", price_source: "manual" },
  other: { asset_class: "other", price_source: "manual" },
};

function AddAssetDialog() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("gold");
  const [f, setF] = useState({ symbol: "", name: "", price_symbol: "", quantity: "", avg_cost: "", price: "", note: "" });
  const save = useFinanceMutation("portfolio.manual_upsert");
  const { toast } = useToast();
  const preset = PRESETS[kind];
  const metal = preset.price_source === "metals";
  // Prices here are for one unit: "0.125" is an eighth of a euro, never 125.
  const num = (s: string) => (s.trim() ? parseNum(s, "quantity") : null);
  const qtyErr = quantityError(f.quantity);
  const costErr = amountError(f.avg_cost, { kind: "quantity" });
  const priceErr = preset.price_source === "manual" ? amountError(f.price, { kind: "quantity" }) : undefined;
  const valid = (num(f.quantity) ?? 0) > 0 && (metal || f.symbol.trim()) && (preset.price_source !== "manual" || num(f.price) !== null)
    && !qtyErr && !costErr && !priceErr;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    save.mutate({
      asset: {
        symbol: metal ? preset.symbol : f.symbol.trim().toUpperCase(),
        name: metal ? preset.name : f.name.trim() || f.symbol.trim().toUpperCase(),
        asset_class: preset.asset_class, currency: "EUR", price_source: preset.price_source,
        price_symbol: metal ? preset.price_symbol : kind === "crypto" ? f.price_symbol.trim() || null : null, unit: preset.unit ?? "unit",
      },
      quantity: num(f.quantity), avg_cost: num(f.avg_cost), cost_currency: "EUR",
      price: preset.price_source === "manual" ? num(f.price) : null, note: f.note.trim() || null,
    }, {
      onSuccess: () => { toast({ title: t("portfolio.added") }); setOpen(false); setF({ symbol: "", name: "", price_symbol: "", quantity: "", avg_cost: "", price: "", note: "" }); },
      onError: (err) => toast({ title: t("portfolio.notAdded"), description: err.message, variant: "destructive" }),
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm"><Plus /> {t("portfolio.addAsset")}</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("portfolio.manualAsset")}</DialogTitle>
          <DialogDescription>{t("portfolio.manualAssetText")}</DialogDescription>
        </DialogHeader>
        <form id="add-asset" className="grid gap-3" onSubmit={submit}>
          <Field id="as-kind" label={t("portfolio.kind")}>
            <NativeSelect id="as-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="gold">{t("portfolio.kindGold")}</option>
              <option value="silver">{t("portfolio.kindSilver")}</option>
              <option value="crypto">{t("portfolio.kindCrypto")}</option>
              <option value="stock">{t("portfolio.kindStock")}</option>
              <option value="etf">ETF</option>
              <option value="other">{t("portfolio.kindOther")}</option>
            </NativeSelect>
          </Field>
          {!metal && (
            <div className="grid grid-cols-2 gap-3">
              <Field id="as-symbol" label={t("portfolio.symbol")} required><Input id="as-symbol" value={f.symbol} maxLength={30} onChange={(e) => setF({ ...f, symbol: e.target.value })} placeholder={kind === "crypto" ? "SOL" : "AAPL"} /></Field>
              <Field id="as-name" label={t("portfolio.name")}><Input id="as-name" value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            </div>
          )}
          {kind === "crypto" && (
            <Field id="as-psym" label="CoinGecko ID" hint={t("portfolio.coingeckoHint")}>
              <Input id="as-psym" value={f.price_symbol} maxLength={60} onChange={(e) => setF({ ...f, price_symbol: e.target.value })} />
            </Field>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field id="as-qty" label={metal ? t("portfolio.qtyGrams") : t("portfolio.quantity")} required hint={metal ? t("portfolio.ounceHint") : undefined} error={qtyErr}>
              <NumberInput id="as-qty" kind="quantity" value={f.quantity} {...invalidProps("as-qty", qtyErr)} onChange={(e) => setF({ ...f, quantity: e.target.value })} />
            </Field>
            <Field id="as-cost" label={metal ? t("portfolio.costPerGram") : t("portfolio.avgCost")} error={costErr}>
              <NumberInput id="as-cost" kind="quantity" value={f.avg_cost} {...invalidProps("as-cost", costErr)} onChange={(e) => setF({ ...f, avg_cost: e.target.value })} />
            </Field>
          </div>
          {preset.price_source === "manual" && (
            <Field id="as-price" label={t("portfolio.currentPrice")} required error={priceErr}><NumberInput id="as-price" kind="quantity" value={f.price} {...invalidProps("as-price", priceErr)} onChange={(e) => setF({ ...f, price: e.target.value })} /></Field>
          )}
          <Field id="as-note" label={t("portfolio.note")} hint={t("portfolio.noteHint")}>
            <Input id="as-note" value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="add-asset" disabled={!valid || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("portfolio.addTheAsset")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Portfolio;
