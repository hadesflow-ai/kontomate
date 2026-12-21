import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { AlertTriangle, CheckCircle2, Download, KeyRound, Landmark, Loader2, Plus, ShieldCheck, Unplug } from "lucide-react";
import { DOWNLOAD_URL } from "@/lib/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiPost, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { config } from "@/lib/config";
import type { Connection } from "@/lib/finance-types";
import { formatDate, formatRelative, PROVIDER_LABEL } from "@/lib/format";
import { ConfirmAction, EmptyState, ErrorState, Field, LoadingRows, Money, NativeSelect, Page, Panel } from "@/components/finance/ui";
import { SyncButton } from "@/components/finance/SyncButton";
import { cn } from "@/lib/utils";
import { intlLocale, t, type MessageKey } from "@/i18n";
import { displayName } from "@/lib/seed-names";
import { translateApiError } from "@/lib/errors";

type PlatformProvider = "binance" | "trading212" | "ibkr" | "kraken" | "coinbase" | "bybit" | "etoro";
interface StoredKey { provider: PlatformProvider; hint: string | null; updated_at: string }
/** POST /api/connections { action: "status" } (server/connections/service.ts): keys are never sent back, only hints. */
interface ConnStatus {
  secure_storage: boolean;
  platforms: StoredKey[];
  enable_banking: { app_id: string; hint: string; updated_at: string } | null;
  redirect_url: string;
  bank_pending: boolean;
  last_bank: { at: string; ok: boolean; bank?: string; accounts?: number; error?: string } | null;
}
const STATUS_KEY = ["connections-status"];
const call = <T = unknown>(body: Record<string, unknown>, timeout = 90_000) => apiPost<T>(config.routes.connections, body, timeout);
const useConnStatus = () =>
  useQuery({ queryKey: STATUS_KEY, queryFn: () => call<ConnStatus>({ action: "status" }), staleTime: 60_000 });

/** What each platform's key consists of (same fields as KEY_FIELDS in server/connections/keys.ts). */
type KeyField = "api_key" | "api_secret" | "token" | "query_id" | "key_name" | "private_key" | "public_key" | "user_key";
const KEY_FIELDS: Record<PlatformProvider, KeyField[]> = {
  binance: ["api_key", "api_secret"],
  trading212: ["api_key", "api_secret"],
  ibkr: ["token", "query_id"],
  kraken: ["api_key", "api_secret"],
  coinbase: ["key_name", "private_key"],
  bybit: ["api_key", "api_secret"],
  etoro: ["public_key", "user_key"],
};
const FIELD_LABEL: Record<KeyField, MessageKey> = {
  api_key: "connections.field.apiKey", api_secret: "connections.field.apiSecret", token: "connections.field.token",
  query_id: "connections.field.queryId", key_name: "connections.field.keyName", private_key: "connections.field.privateKey",
  public_key: "connections.field.publicKey", user_key: "connections.field.userKey",
};
// Not secret on their own: shown as typed. Everything else is a password field.
const VISIBLE_FIELDS: KeyField[] = ["query_id", "key_name"];

// Countries Enable Banking covers; names come from the browser in the UI language.
const COUNTRY_CODES = ["BG", "AT", "BE", "DE", "GR", "DK", "EE", "IE", "ES", "IT", "LV", "LT", "LU", "NL", "PL", "PT", "RO", "SK", "SI", "FI", "FR", "HR", "CZ", "SE"];
function countries(): [string, string][] {
  const names = new Intl.DisplayNames([intlLocale()], { type: "region" });
  return COUNTRY_CODES.map((c): [string, string] => [c, names.of(c) ?? c]).sort((a, b) => a[1].localeCompare(b[1], intlLocale()));
}

/** Platforms that don't report a key's rights: KontoMate can't refuse a key that can trade there (server/connections/platforms). */
const UNCHECKED_RIGHTS = new Set<PlatformProvider>(["trading212", "etoro"]);

const PLATFORMS: { provider: PlatformProvider; name: string; what: MessageKey; steps: MessageKey[] }[] = [
  {
    provider: "binance", name: "Binance", what: "connections.binance.what",
    steps: ["connections.binance.step1", "connections.binance.step2", "connections.binance.step3", "connections.binance.step4"],
  },
  {
    provider: "trading212", name: "Trading 212", what: "connections.trading212.what",
    steps: ["connections.trading212.step1", "connections.trading212.step2", "connections.trading212.step3"],
  },
  {
    provider: "ibkr", name: "Interactive Brokers", what: "connections.ibkr.what",
    steps: ["connections.ibkr.step1", "connections.ibkr.step2", "connections.ibkr.step3", "connections.ibkr.step4"],
  },
  {
    provider: "etoro", name: "eToro", what: "connections.etoro.what",
    steps: ["connections.etoro.step1", "connections.etoro.step2", "connections.etoro.step3", "connections.etoro.step4"],
  },
  {
    provider: "kraken", name: "Kraken", what: "connections.kraken.what",
    steps: ["connections.kraken.step1", "connections.kraken.step2", "connections.kraken.step3"],
  },
  {
    provider: "coinbase", name: "Coinbase", what: "connections.coinbase.what",
    steps: ["connections.coinbase.step1", "connections.coinbase.step2", "connections.coinbase.step3"],
  },
  {
    provider: "bybit", name: "Bybit", what: "connections.bybit.what",
    steps: ["connections.bybit.step1", "connections.bybit.step2", "connections.bybit.step3"],
  },
];

const Connections = () => {
  const list = useFinance<{ items: Connection[] }>("connections.list");
  const status = useConnStatus();
  const conns = list.data?.items ?? [];
  const banks = conns.filter((c) => c.provider === "enable_banking" && c.status !== "revoked");
  const others = conns.filter((c) => c.provider === "manual" || c.provider === "import");
  const s = status.data;

  return (
    <Page title={t("connections.title")} subtitle={t("connections.subtitle")} right={<SyncButton label={t("connections.syncAll")} />}>
      {list.isLoading || status.isLoading ? <LoadingRows rows={6} /> : list.error ? <Panel><ErrorState error={list.error} onRetry={() => list.refetch()} /></Panel> : (
        <div className="space-y-4">
          {__DEMO__ && (
            <div role="status" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 card-soft sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="font-medium">{t("demo.connectTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("demo.connectText")}</p>
              </div>
              <Button asChild className="shrink-0"><a href={DOWNLOAD_URL} target="_blank" rel="noreferrer"><Download /> {t("demo.download")}</a></Button>
            </div>
          )}
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>{t(s?.secure_storage ? "connections.keysLocal" : "connections.keysLocalPlain")}</span>
          </p>
          <Panel title={t("connections.banks")} description={t("connections.banksText")}
            action={s?.enable_banking ? <ConnectBankDialog /> : undefined}>
            {!s?.enable_banking ? (
              <BankAppSetup redirectUrl={s?.redirect_url ?? ""} />
            ) : (
              <>
                {banks.length ? (
                  <ul className="space-y-3">{banks.map((c) => <BankRow key={c.id} conn={c} />)}</ul>
                ) : (
                  <EmptyState icon={Landmark} title={t("connections.noBanks")} text={t("connections.noBanksText")} />
                )}
                <BankAppRow app={s.enable_banking} />
              </>
            )}
          </Panel>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {PLATFORMS.map((p) => (
              <PlatformCard key={p.provider} platform={p}
                conn={conns.find((c) => c.provider === p.provider && c.status !== "revoked")}
                stored={s?.platforms.find((k) => k.provider === p.provider)} />
            ))}
          </div>

          {others.length > 0 && (
            <Panel title={t("connections.manual")}>
              <ul className="divide-y divide-border">
                {others.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
                    <span className="min-w-0 flex-1 font-medium">{displayName(c.name)} <span className="text-xs font-normal text-muted-foreground">({PROVIDER_LABEL[c.provider]})</span></span>
                    <span className="text-xs text-muted-foreground">{t("connections.accountsCount", { count: c.accounts.length })}{c.last_synced_at ? t("connections.importedWhen", { when: formatRelative(c.last_synced_at) }) : ""}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      )}
    </Page>
  );
};

/** The user's own Enable Banking application: the steps, then its id and private key. */
function BankAppSetup({ redirectUrl, change = false, onDone }: { redirectUrl: string; change?: boolean; onDone?: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [appId, setAppId] = useState("");
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setKey(await file.text());
    // The control panel names the file after the application id.
    const id = /^([0-9a-f-]{20,60})\.pem$/i.exec(file.name)?.[1];
    if (id && !appId) setAppId(id);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await call({ action: "set_bank_app", app_id: appId, private_key: key });
      setKey("");
      toast({ title: t("connections.bankAppSaved") });
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      onDone?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("api.unavailable"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 text-sm">
      {!change && (
        <>
          <p className="text-muted-foreground">{t("connections.bankAppIntro")}</p>
          <p className="text-muted-foreground">{t("connections.bankAppAlt")}</p>
          <ol className="list-decimal space-y-1.5 pl-5">
            <li>{t("connections.bankApp.step1")}</li>
            <li>{t("connections.bankApp.step2")}</li>
            <li>{t("connections.bankApp.step3")} <code className="break-all rounded bg-secondary px-1.5 py-0.5 font-mono text-xs">{redirectUrl}</code></li>
            <li>{t("connections.bankApp.step4")}</li>
            <li>{t("connections.bankApp.step5")}</li>
          </ol>
        </>
      )}
      <form onSubmit={save} className="max-w-lg space-y-3" autoComplete="off">
        <Field id="eb-app" label={t("connections.bankAppId")}>
          <Input id="eb-app" spellCheck={false} value={appId} onChange={(e) => setAppId(e.target.value.trim())} placeholder="00000000-0000-0000-0000-000000000000" />
        </Field>
        <Field id="eb-key" label={t("connections.bankAppKey")} hint={t("connections.bankAppKeyHint")}>
          <Input id="eb-key" type="file" accept=".pem,.key,.txt" onChange={(e) => readFile(e.target.files?.[0])} />
        </Field>
        {key && <p className="text-xs text-success">{t("connections.bankAppKeyRead")}</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button type="submit" disabled={!appId || !key || saving}>
          {saving ? <><Loader2 className="animate-spin" /> {t("connections.checkingKey")}</> : t("connections.bankAppSave")}
        </Button>
      </form>
    </div>
  );
}

function BankAppRow({ app }: { app: NonNullable<ConnStatus["enable_banking"]> }) {
  const qc = useQueryClient();
  const refresh = useRefreshFinance();
  const { toast } = useToast();
  const [changing, setChanging] = useState(false);
  const remove = async () => {
    try {
      await call({ action: "remove_bank_app" }, 120_000);
      toast({ title: t("connections.bankAppRemoved") });
      qc.invalidateQueries({ queryKey: STATUS_KEY });
      refresh();
    } catch (e) {
      toast({ title: t("connections.notRemoved"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    }
  };
  return (
    <div className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <KeyRound className="h-3.5 w-3.5" aria-hidden />
        <span className="flex-1">{t("connections.bankAppOn", { hint: app.hint })}</span>
        <Button variant="ghost" size="sm" onClick={() => setChanging((v) => !v)}>{t("connections.changeKey")}</Button>
        <ConfirmAction trigger={<Button variant="ghost" size="sm"><Unplug /> {t("connections.bankAppRemove")}</Button>}
          title={t("connections.bankAppRemoveTitle")} description={t("connections.bankAppRemoveText")}
          confirmLabel={t("connections.bankAppRemove")} onConfirm={remove} />
      </div>
      {changing && <div className="mt-3"><BankAppSetup redirectUrl="" change onDone={() => setChanging(false)} /></div>}
    </div>
  );
}

function StatusBadge({ conn }: { conn?: Connection }) {
  if (!conn) return <span className="text-xs text-muted-foreground">{t("connections.notSynced")}</span>;
  const ok = conn.status === "active";
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs", ok ? "text-success" : "text-destructive")}>
      {ok ? <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> : <AlertTriangle className="h-3.5 w-3.5" aria-hidden />}
      {ok ? t("connections.synced", { when: formatRelative(conn.last_synced_at) }) : conn.status === "expired" ? t("connections.expired") : t("connections.error")}
    </span>
  );
}

function BankRow({ conn }: { conn: Connection }) {
  const { toast } = useToast();
  const refresh = useRefreshFinance();
  const [busy, setBusy] = useState(false);
  const days = conn.consent_expires_at ? Math.ceil((new Date(conn.consent_expires_at).getTime() - Date.now()) / 864e5) : null;

  const revoke = async () => {
    setBusy(true);
    try {
      await call({ action: "remove_bank", session_id: conn.external_id });
      toast({ title: t("connections.disconnected", { name: conn.name }), description: t("connections.disconnectedText") });
      refresh();
    } catch (e) {
      toast({ title: t("connections.notRemoved"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="rounded-md border border-border p-4">
      <div className="flex flex-wrap items-start gap-3">
        <Landmark className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{conn.name}</p>
          <StatusBadge conn={conn} />
          {conn.last_error && conn.status !== "active" && <p className="mt-1 text-xs text-destructive">{translateApiError(conn.last_error)}</p>}
          <p className={cn("mt-1 text-xs", days !== null && days <= 7 ? "text-warning" : "text-muted-foreground")}>
            {conn.consent_expires_at ? `${t("connections.validUntil", { date: formatDate(conn.consent_expires_at) })}${days !== null && days >= 0 ? t("connections.daysLeft", { count: days }) : ""}` : ""}
          </p>
        </div>
        {/* On phones the buttons get their own row under the name, so the status text isn't squeezed. */}
        <div className="flex w-full flex-wrap gap-2 pl-8 sm:w-auto sm:pl-0">
          {conn.status !== "revoked" && conn.status !== "expired" && <SyncButton connectionId={conn.id} label={t("connections.syncOne", { name: conn.name })} />}
          {(conn.status !== "active" || (days !== null && days <= 14)) && <ConnectBankDialog reconnect={{ bank: conn.institution ?? conn.name, country: conn.country ?? "BG" }} />}
          <ConfirmAction trigger={<Button variant="ghost" size="sm" disabled={busy}><Unplug /> {t("connections.disconnect")}</Button>}
            title={t("connections.disconnectTitle", { name: conn.name })} description={t("connections.disconnectText")}
            confirmLabel={t("connections.disconnectConfirm")} onConfirm={revoke} />
        </div>
      </div>
      {conn.accounts.length > 0 && (
        <ul className="mt-3 divide-y divide-border border-t border-border">
          {conn.accounts.map((a) => <BankAccountRow key={a.id} account={a} />)}
        </ul>
      )}
    </li>
  );
}

/** A bank account under its connection. A hidden one (by you, or because the bank didn't share it) is not
 * fetched or counted; "Show" brings it back at the next sync. */
function BankAccountRow({ account: a }: { account: Connection["accounts"][number] }) {
  const update = useFinanceMutation("accounts.update");
  const { toast } = useToast();
  return (
    <li className="flex items-center justify-between gap-2 py-2 text-sm">
      <span className={cn("min-w-0 truncate", a.is_hidden && "text-muted-foreground")}>
        {a.name}{a.iban ? <span className="text-xs text-muted-foreground">, {a.iban}</span> : null}
        {a.is_hidden && <span className="ml-2 rounded border border-border px-1.5 text-[11px]">{t("connections.hidden")}</span>}
      </span>
      {a.is_hidden ? (
        <Button size="sm" variant="ghost" disabled={update.isPending}
          onClick={() => update.mutate({ id: a.id, is_hidden: false }, { onSuccess: () => toast({ title: t("connections.shownAgain", { name: a.name }) }) })}>
          {t("connections.show")}
        </Button>
      ) : <Money value={a.balance} currency={a.balance_currency ?? a.currency} />}
    </li>
  );
}

function PlatformCard({ platform: p, conn, stored }: { platform: (typeof PLATFORMS)[number]; conn?: Connection; stored?: StoredKey }) {
  const configured = !!stored;
  const { toast } = useToast();
  const qc = useQueryClient();
  const refresh = useRefreshFinance();
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    setBusy(true);
    try {
      await call({ action: "remove_platform", provider: p.provider });
      toast({ title: t("connections.keyRemoved", { name: p.name }), description: t("connections.keyRemovedText") });
      qc.invalidateQueries({ queryKey: STATUS_KEY });
      refresh();
    } catch (e) {
      toast({ title: t("connections.keyNotRemoved"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col rounded-md border border-border bg-card p-4">
      <h2 className="font-semibold">{p.name}</h2>
      <p className="text-sm text-muted-foreground">{t(p.what)}</p>
      <div className="mt-3 flex-1">
        {configured ? (
          <>
            <StatusBadge conn={conn} />
            {conn?.last_error && conn.status !== "active" && <p className="mt-1 text-xs text-destructive">{translateApiError(conn.last_error)}</p>}
            {conn?.accounts.map((a) => (
              <p key={a.id} className="mt-2 flex justify-between text-sm"><span>{displayName(a.name)}</span>{a.balance !== null && <Money value={a.balance} currency={a.balance_currency ?? a.currency} />}</p>
            ))}
            <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
              <KeyRound className="h-3.5 w-3.5" aria-hidden />
              {t("connections.keyHint", { hint: stored?.hint ?? "" })}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <SyncButton provider={p.provider} label={t("connections.syncOne", { name: p.name })} />
              <KeyDialog platform={p} label={t("connections.changeKey")} variant="ghost" />
              {stored && (
                <ConfirmAction trigger={<Button variant="ghost" size="sm" disabled={busy}><Unplug /> {t("connections.removeKey")}</Button>}
                  title={t("connections.removeKeyTitle", { name: p.name })} description={t("connections.removeKeyText", { name: p.name })}
                  confirmLabel={t("connections.removeKey")} onConfirm={remove} />
              )}
            </div>
          </>
        ) : (
          <>
            <details className="text-sm">
              <summary className="cursor-pointer text-primary">{t("connections.howTo")}</summary>
              <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground">{p.steps.map((s) => <li key={s}>{t(s)}</li>)}</ol>
            </details>
            <div className="mt-3"><KeyDialog platform={p} label={t("connections.addKey")} /></div>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * Paste a platform's read-only key. The server reads the platform with it first (a key that can trade or move
 * money, or a wrong key, is refused), then stores it encrypted and syncs; the key is never shown again.
 */
function KeyDialog({ platform: p, label, variant = "default" }: { platform: (typeof PLATFORMS)[number]; label: string; variant?: "default" | "ghost" }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Partial<Record<KeyField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();
  const qc = useQueryClient();
  const refresh = useRefreshFinance();
  const fields = KEY_FIELDS[p.provider];
  const complete = fields.every((f) => (values[f] ?? "").trim());

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) { setValues({}); setError(null); } // never keep a key in memory longer than needed
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    setError(null);
    try {
      await call({ action: "save_platform", provider: p.provider, fields: values });
      toast({ title: t("connections.keySaved", { name: p.name }), description: t("connections.keySavedText") });
      qc.invalidateQueries({ queryKey: STATUS_KEY });
      refresh();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("connections.keyFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild><Button size="sm" variant={variant}><KeyRound /> {label}</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("connections.keyTitle", { name: p.name })}</DialogTitle>
          <DialogDescription>{t(UNCHECKED_RIGHTS.has(p.provider) ? "connections.keyTextUnchecked" : "connections.keyText")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={save} className="space-y-4" autoComplete="off">
          {fields.map((f) => {
            const id = `key-${p.provider}-${f}`;
            return (
              <Field key={f} id={id} label={t(FIELD_LABEL[f])} required>
                {f === "private_key" ? (
                  <Textarea id={id} rows={5} spellCheck={false} className="font-mono text-xs" value={values[f] ?? ""}
                    placeholder="-----BEGIN EC PRIVATE KEY-----" onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))} />
                ) : (
                  <Input id={id} type={VISIBLE_FIELDS.includes(f) ? "text" : "password"} spellCheck={false} autoComplete="off"
                    value={values[f] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))} />
                )}
              </Field>
            );
          })}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={!complete || saving}>
            {saving ? <><Loader2 className="animate-spin" /> {t("connections.checkingKey")}</> : t("connections.saveKey")}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Choose a bank: its consent page opens in the browser. Afterwards the bank sends the browser to an address on this
 * computer that shows "can't be reached"; the user pastes that address here, and the first sync runs.
 */
function ConnectBankDialog({ reconnect }: { reconnect?: { bank: string; country: string } }) {
  const [open, setOpen] = useState(false);
  const [country, setCountry] = useState(reconnect?.country ?? "BG");
  const [q, setQ] = useState("");
  const [going, setGoing] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const { toast } = useToast();
  const qc = useQueryClient();
  const refresh = useRefreshFinance();
  const banks = useQuery({
    queryKey: ["banks", country], enabled: open && !reconnect, staleTime: 3600_000,
    queryFn: () => call<{ items: { name: string; logo: string | null; beta: boolean }[] }>({ action: "banks", country }),
  });
  const filtered = useMemo(() => (banks.data?.items ?? []).filter((b) => b.name.toLowerCase().includes(q.toLowerCase())), [banks.data, q]);

  const finish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pasted.trim() || finishing) return;
    setFinishing(true);
    setPasteError(null);
    try {
      const r = await call<{ ok: boolean; bank?: string; accounts?: number; error?: string }>({ action: "finish_bank", url: pasted }, 180_000);
      setPasted("");
      setWaiting(false);
      setGoing(null);
      setOpen(false);
      refresh();
      qc.invalidateQueries({ queryKey: STATUS_KEY });
      if (r.ok) toast({ title: t("connections.bankConnected", { name: r.bank ?? "" }), description: t("connections.accountsCount", { count: r.accounts ?? 0 }) });
      else toast({ title: t("connections.connectFailed"), description: translateApiError(r.error) ?? "", variant: "destructive" });
    } catch (err) {
      setPasteError(err instanceof Error ? err.message : t("connections.connectFailed"));
    } finally {
      setFinishing(false);
    }
  };

  const connect = async (bank: string, c = country) => {
    setGoing(bank);
    try {
      const { url } = await call<{ url: string }>({ action: "connect_bank", bank, country: c, language: intlLocale().slice(0, 2) });
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      window.open(url, "_blank", "noopener"); // the desktop app opens it in the system browser
      setWaiting(true);
      setOpen(true);
    } catch (e) {
      setGoing(null);
      toast({ title: t("connections.connectFailed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    }
  };

  const cancel = async () => {
    await call({ action: "cancel_bank" }).catch(() => undefined);
    setWaiting(false);
    setGoing(null);
    setPasted("");
    setPasteError(null);
    qc.invalidateQueries({ queryKey: STATUS_KEY });
  };

  const waitingView = (
    <form onSubmit={finish} className="space-y-3 py-2 text-sm" autoComplete="off">
      <p className="font-medium">{t("connections.waitingBank", { name: going ?? "" })}</p>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>{t("connections.pasteStep1")}</li>
        <li>{t("connections.pasteStep2")}</li>
        <li>{t("connections.pasteStep3")}</li>
      </ol>
      <Field id="bank-return-url" label={t("connections.pasteLabel")}>
        <Input id="bank-return-url" spellCheck={false} value={pasted} onChange={(e) => setPasted(e.target.value)}
          placeholder="https://127.0.0.1:47615/bank-callback?code=…" />
      </Field>
      {pasteError && <p role="alert" className="text-destructive">{pasteError}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!pasted.trim() || finishing}>
          {finishing ? <><Loader2 className="animate-spin" /> {t("connections.pasteBusy")}</> : t("connections.pasteButton")}
        </Button>
        <Button type="button" variant="outline" onClick={cancel} disabled={finishing}>{t("connections.cancelConnect")}</Button>
      </div>
    </form>
  );

  if (reconnect && !open) {
    return (
      <Button size="sm" onClick={() => connect(reconnect.bank, reconnect.country)} disabled={!!going}>
        {going ? <Loader2 className="animate-spin" /> : <Landmark />} {t("connections.reconnect")}
      </Button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && waiting) void cancel(); setOpen(v); }}>
      {!reconnect && <DialogTrigger asChild><Button size="sm"><Plus /> {t("connections.connectBank")}</Button></DialogTrigger>}
      <DialogContent className="max-h-[90vh] overflow-hidden">
        <DialogHeader>
          <DialogTitle>{t("connections.dialogTitle")}</DialogTitle>
          <DialogDescription>{t("connections.dialogText")}</DialogDescription>
        </DialogHeader>
        {waiting ? waitingView : (
          <>
            <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-2">
              <NativeSelect aria-label={t("connections.country")} value={country} onChange={(e) => setCountry(e.target.value)}>
                {countries().map(([code, name]) => <option key={code} value={code}>{name}</option>)}
              </NativeSelect>
              <Input aria-label={t("connections.searchBank")} placeholder={t("connections.searchBank")} value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="max-h-[50vh] overflow-y-auto rounded-md border border-border modern-scrollbar">
              {banks.isLoading ? <div className="p-3"><LoadingRows rows={4} /></div> : banks.error ? <ErrorState error={banks.error} onRetry={() => banks.refetch()} /> : filtered.length ? (
                <ul className="divide-y divide-border">
                  {filtered.map((b) => (
                    <li key={b.name}>
                      <button type="button" disabled={!!going} onClick={() => connect(b.name)}
                        className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:opacity-60">
                        {b.logo ? <img src={b.logo} alt="" referrerPolicy="no-referrer" className="h-7 w-7 rounded bg-white object-contain p-0.5" loading="lazy" /> : <Landmark className="h-5 w-5 text-muted-foreground" aria-hidden />}
                        <span className="min-w-0 flex-1 truncate font-medium">{b.name}</span>
                        {b.beta && <span className="text-[11px] text-muted-foreground">{t("connections.beta")}</span>}
                        {going === b.name && <Loader2 className="h-4 w-4 animate-spin" />}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="p-4 text-sm text-muted-foreground">{t("connections.noBanksFound")}</p>}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default Connections;
