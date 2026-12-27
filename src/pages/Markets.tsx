import { useState } from "react";
import { PriceAttribution } from "@/components/finance/PriceAttribution";
import { BellPlus, LineChart, Loader2, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useFinance, useFinanceMutation } from "@/lib/api";
import { assetDetail, assetTitle, isMetal } from "@/lib/asset-name";
import type { Asset, WatchItem } from "@/lib/finance-types";
import { ASSET_CLASS_LABEL, formatPrice, formatRelative } from "@/lib/format";
import { t } from "@/i18n";
import { suggestedThreshold, thresholdFor, type PriceAlertKind } from "@/lib/price-alert";
import { amountError, invalidProps, parseNum, percentError } from "@/lib/validate";
import { NumberInput } from "@/components/finance/NumberInput";
import { ChangePill, EmptyState, ErrorState, Field, LoadingRows, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { Sparkline } from "@/components/finance/charts";
import { cn } from "@/lib/utils";

/** Markets: watchlist with live prices (crypto, stocks, ETFs, gold) and quick price alerts. */
const Markets = () => {
  const q = useFinance<{ items: WatchItem[] }>("markets.watchlist");
  const [alertFor, setAlertFor] = useState<WatchItem | null>(null);
  const remove = useFinanceMutation("markets.watch_remove");
  const { toast } = useToast();

  return (
    <Page title={t("markets.title")} subtitle={t("markets.subtitle")} right={!!q.data?.items.length && <AddWatchDialog />}>
      {q.isLoading ? <LoadingRows rows={6} /> : q.error || !q.data ? <Panel><ErrorState error={q.error} onRetry={() => q.refetch()} /></Panel> : q.data.items.length ? (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
          {q.data.items.map((w) => {
            const title = assetTitle(w.symbol);
            return (
              <li key={w.asset_id} className="rounded-md border border-border bg-card p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="stat-number font-semibold">{title}</p>
                    <p className="truncate text-xs text-muted-foreground">{assetDetail(w.symbol, w.name, isMetal(w.symbol) ? null : ASSET_CLASS_LABEL[w.asset_class] ?? w.asset_class, w.held ? t("markets.inPortfolio") : null)}</p>
                  </div>
                  <Button variant="ghost" size="icon" className="-mr-2 -mt-2" aria-label={t("markets.removeFromList", { symbol: title })}
                    onClick={() => remove.mutate({ asset_id: w.asset_id }, { onSuccess: () => toast({ title: t("markets.removed", { symbol: title }) }) })}>
                    <X className="h-4 w-4" />
                  </Button>
                </div>
                <div className="mt-3 flex items-end justify-between gap-3">
                  <div>
                    <p className="stat-number text-xl">{w.price !== null ? formatPrice(w.price, w.currency ?? "EUR") : "—"}{w.unit === "g" && w.price !== null ? t("markets.perGram") : ""}</p>
                    <p className="mt-1">
                      {w.change_24h_pct === null ? <span className="text-sm text-muted-foreground">{t("markets.no24h")}</span> : <ChangePill pct={w.change_24h_pct} suffix={t("portfolio.h24")} />}
                    </p>
                  </div>
                  {w.history.length > 1 && <Sparkline data={w.history} up={w.history[w.history.length - 1].close >= w.history[0].close} />}
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 border-t border-border pt-3 text-xs text-muted-foreground">
                  <span>{w.updated_at ? t("markets.updated", { when: formatRelative(w.updated_at) }) : t("markets.noPrice")}</span>
                  <Button variant="ghost" size="sm" className="h-8" onClick={() => setAlertFor(w)}>
                    <BellPlus /> {w.alerts ? t("markets.alertsCount", { count: w.alerts }) : t("markets.priceAlert")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <Panel><EmptyState icon={LineChart} title={t("markets.empty")} text={t("markets.emptyText")} action={<AddWatchDialog />} /></Panel>
      )}
      <PriceAttribution />
      {alertFor && <PriceAlertDialog item={alertFor} onClose={() => setAlertFor(null)} />}
    </Page>
  );
};

function AddWatchDialog() {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [q, setQ] = useState("");
  const [f, setF] = useState({ symbol: "", name: "", asset_class: "crypto", price_symbol: "" });
  const search = useFinance<{ items: Asset[] }>("assets.search", { q }, { enabled: open });
  const add = useFinanceMutation("markets.watch_add");
  const { toast } = useToast();

  const done = (label: string) => ({
    onSuccess: () => { toast({ title: t("markets.added", { label }), description: t("markets.addedText") }); setOpen(false); },
    onError: (err: Error) => toast({ title: t("markets.notAdded"), description: err.message, variant: "destructive" }),
  });
  // Crypto: CoinGecko. Stocks/ETFs: the price Trading 212 / IBKR report while you hold them.
  const crypto = f.asset_class === "crypto";
  const source = crypto ? "coingecko" : "provider";

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm"><Plus /> {t("common.add")}</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("markets.watchPrice")}</DialogTitle>
          <DialogDescription>{t("markets.watchPriceText")}</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2" role="tablist" aria-label={t("markets.howToAdd")}>
          <Button role="tab" aria-selected={mode === "existing"} variant={mode === "existing" ? "secondary" : "ghost"} size="sm" onClick={() => setMode("existing")}>{t("markets.fromList")}</Button>
          <Button role="tab" aria-selected={mode === "new"} variant={mode === "new" ? "secondary" : "ghost"} size="sm" onClick={() => setMode("new")}>{t("markets.newAsset")}</Button>
        </div>
        {mode === "existing" ? (
          <div className="space-y-2">
            <Input aria-label={t("markets.searchAsset")} placeholder={t("markets.searchPlaceholder")} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
            <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border modern-scrollbar">
              {search.isLoading ? <li className="p-3"><LoadingRows rows={2} /></li> : (search.data?.items ?? []).map((a) => (
                <li key={a.id}>
                  <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                    onClick={() => add.mutate({ asset_id: a.id }, done(assetTitle(a.symbol)))}>
                    <span className="stat-number min-w-16 font-semibold">{assetTitle(a.symbol)}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{assetDetail(a.symbol, a.name)}</span>
                    <span className="stat-number">{a.price !== null ? formatPrice(a.price, a.price_currency ?? "EUR") : ""}</span>
                  </button>
                </li>
              ))}
              {search.data && !search.data.items.length && <li className="p-3 text-sm text-muted-foreground">{t("markets.noMatches")}</li>}
            </ul>
          </div>
        ) : (
          <form id="watch-new" className="grid gap-3" onSubmit={(e) => {
            e.preventDefault();
            add.mutate({ asset: { symbol: f.symbol.trim().toUpperCase(), name: f.name.trim() || f.symbol.trim().toUpperCase(), asset_class: f.asset_class,
              currency: "EUR", price_source: source, price_symbol: crypto ? f.price_symbol.trim() : null } }, done(f.symbol.toUpperCase()));
          }}>
            <div className="grid grid-cols-2 gap-3">
              <Field id="w-class" label={t("portfolio.kind")}>
                <NativeSelect id="w-class" value={f.asset_class} onChange={(e) => setF({ ...f, asset_class: e.target.value })}>
                  <option value="crypto">{t("portfolio.kindCrypto")}</option><option value="stock">{t("portfolio.kindStock")}</option><option value="etf">ETF</option>
                </NativeSelect>
              </Field>
              <Field id="w-symbol" label={t("portfolio.symbol")} required><Input id="w-symbol" value={f.symbol} maxLength={30} onChange={(e) => setF({ ...f, symbol: e.target.value })} /></Field>
            </div>
            <Field id="w-name" label={t("portfolio.name")}><Input id="w-name" value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            {crypto ? (
              <Field id="w-psym" label="CoinGecko ID" required hint={t("markets.coingeckoHint")}>
                <Input id="w-psym" value={f.price_symbol} maxLength={60} onChange={(e) => setF({ ...f, price_symbol: e.target.value })} />
              </Field>
            ) : <p className="text-sm text-muted-foreground">{t("markets.providerHint")}</p>}
          </form>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>{t("common.close")}</Button>
          {mode === "new" && (
            <Button type="submit" form="watch-new" disabled={!f.symbol.trim() || (crypto && !f.price_symbol.trim()) || add.isPending}>
              {add.isPending && <Loader2 className="animate-spin" />}{t("markets.addToList")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PriceAlertDialog({ item, onClose }: { item: WatchItem; onClose: () => void }) {
  const [kind, setKind] = useState<PriceAlertKind>("price_above");
  const [threshold, setThreshold] = useState(suggestedThreshold("price_above", item.price));
  const save = useFinanceMutation("alerts.upsert");
  const { toast } = useToast();
  const thErr = kind === "price_change_pct" ? percentError(threshold, 100) : amountError(threshold, { positive: true, kind: "quantity" });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("markets.alertFor", { symbol: assetTitle(item.symbol) })}</DialogTitle>
          <DialogDescription>{t("markets.alertNow", { price: item.price !== null ? formatPrice(item.price, item.currency ?? "EUR") : "—", unit: item.unit === "g" ? t("markets.perGramLong") : "" })}</DialogDescription>
        </DialogHeader>
        <form id="alert-form" className="grid gap-3" onSubmit={(e) => {
          e.preventDefault();
          if (thErr) return;
          save.mutate({ kind, asset_id: item.asset_id, threshold: parseNum(threshold, "quantity") }, {
            onSuccess: () => { toast({ title: t("markets.alertCreated") }); onClose(); },
            onError: (err) => toast({ title: t("markets.alertNotCreated"), description: err.message, variant: "destructive" }),
          });
        }}>
          <Field id="al-kind" label={t("markets.when")}>
            <NativeSelect id="al-kind" value={kind} onChange={(e) => {
              const next = e.target.value as PriceAlertKind;
              setThreshold(thresholdFor(next, { kind, value: threshold }, item.price));
              setKind(next);
            }}>
              <option value="price_above">{t("markets.priceAbove")}</option>
              <option value="price_below">{t("markets.priceBelow")}</option>
              <option value="price_change_pct">{t("markets.changeAbove")}</option>
            </NativeSelect>
          </Field>
          <Field id="al-th" label={kind === "price_change_pct" ? t("markets.percent") : t("markets.priceIn", { currency: item.currency ?? "EUR" })} required error={thErr}>
            <NumberInput id="al-th" kind="quantity" isPublic value={threshold} {...invalidProps("al-th", thErr)} onChange={(e) => setThreshold(e.target.value)} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form="alert-form" disabled={!threshold || !!thErr || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("markets.createAlert")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default Markets;
