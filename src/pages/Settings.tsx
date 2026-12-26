import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { Download, FolderInput, FolderOpen, HardDriveDownload, History, Loader2, Monitor, Moon, Sun, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiPost, finance, useFinance, useFinanceMutation, useRefreshFinance } from "@/lib/api";
import { config } from "@/lib/config";
import type { Settings as SettingsData } from "@/lib/finance-types";
import { ConfirmAction, Field, LoadingRows, Page, Panel, QueryState } from "@/components/finance/ui";
import { useTheme, type ThemePreference } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { t, type MessageKey } from "@/i18n";
import { LanguageSelect } from "@/components/LanguageSelect";
import { formatDate, todayIso } from "@/lib/format";
import { translateApiError } from "@/lib/errors";
import { askInDialog, backupCall, type BackupStatus } from "@/lib/backup";
import { useMcpInfo } from "@/lib/mcp-info";
import { namesFrom } from "@/lib/own-names";
import { useUpdateStatus } from "@/lib/update-status";
import { useOnboarding } from "@/lib/onboarding";
import { DOWNLOAD_URL } from "@/lib/app";
import { DemoDataSettings, GuideSettings } from "@/components/onboarding/Onboarding";
import { DataSafetySection } from "@/components/DataSafety";
import { ActionRow } from "@/components/ActionRow";
import { AppLockPanel } from "@/components/AppLock";
import { useLockStatus } from "@/lib/app-lock";
import { AiPanel } from "@/components/AiSettings";
import { McpPanel } from "@/components/McpSettings";
import { UpdatePanel } from "@/components/UpdateSettings";

/** The server's fixed confirmation token for delete-all; the user types the translated word. */
const DELETE_TOKEN = "ИЗТРИЙ";

const THEME_OPTIONS: { value: ThemePreference; label: MessageKey; icon: React.ElementType }[] = [
  { value: "light", label: "settings.themeLight", icon: Sun },
  { value: "dark", label: "settings.themeDark", icon: Moon },
  { value: "system", label: "settings.themeSystem", icon: Monitor },
];

/** Light / dark / follow the device. Saved in this browser only. */
function AppearancePanel() {
  const { preference, setPreference } = useTheme();
  const { toast } = useToast();
  const settings = useFinance<SettingsData>("settings.get");
  const setNav = useFinanceMutation("settings.set");
  return (
    <Panel title={t("settings.appearance")} description={t("settings.appearanceText")}>
      <fieldset>
        <legend className="sr-only">{t("settings.theme")}</legend>
        <div className="grid grid-cols-3 gap-2 rounded-md bg-secondary p-1">
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
            <label key={value} className={cn(
              "flex cursor-pointer flex-col items-center gap-1.5 rounded-sm px-2 py-2.5 text-center text-sm font-semibold transition-colors",
              "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
              preference === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}>
              <input type="radio" name="theme" value={value} checked={preference === value} onChange={() => setPreference(value)} className="sr-only" />
              <Icon className={cn("h-5 w-5", preference === value && "text-primary")} aria-hidden />
              {t(label)}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <LanguageSelect />
        <p className="text-sm text-muted-foreground">{t("settings.languageText")}</p>
      </div>
      <div className="mt-4 border-t border-border pt-4">
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={settings.data?.settings.nav_show_all === true} disabled={!settings.data || setNav.isPending}
            onCheckedChange={(v) => setNav.mutate({ key: "nav_show_all", value: v }, { onError: (e) => toast({ title: e.message, variant: "destructive" }) })}
            aria-label={t("settings.navShowAll")} aria-describedby="nav-show-all-text" />
          {t("settings.navShowAll")}
        </label>
        <p id="nav-show-all-text" className="mt-1.5 text-sm text-muted-foreground">{t("settings.navShowAllText")}</p>
      </div>
    </Panel>
  );
}

/** The page's sections in order: what everyone needs first, the technical ones later, deleting last. */
const SECTIONS: { id: string; title: MessageKey }[] = [
  { id: "appearance", title: "settings.appearance" },
  { id: "lock", title: "lock.settingsTitle" },
  { id: "backups", title: "settings.backups" },
  { id: "data", title: "settings.yourData" },
  { id: "notifications", title: "settings.notifications" },
  { id: "ai", title: "ai.title" },
  { id: "mcp", title: "mcp.title" },
  { id: "updates", title: "update.title" },
  { id: "delete", title: "settings.deleteAll" },
];

/** Links to the sections that this installation has: the online demo has none that need the desktop app. */
function SectionList() {
  const mcp = useMcpInfo().data?.available;
  const updates = useUpdateStatus().data;
  const missing = [
    ...(__DEMO__ ? ["lock", "backups", "ai"] : []), ...(mcp ? [] : ["mcp"]), ...(updates && updates.state !== "unsupported" ? [] : ["updates"]),
  ];
  return (
    <nav aria-label={t("settings.sections")}>
      <ul className="flex flex-wrap gap-2">
        {SECTIONS.filter((s) => !missing.includes(s.id)).map((s) => (
          <li key={s.id}>
            <a href={`#${s.id}`} className="inline-flex min-h-9 items-center rounded-full border border-border bg-card px-3.5 text-sm font-medium transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {t(s.title)}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Where the list on top and links such as /settings#lock land. A panel that shows nothing here leaves no gap. */
const Section = ({ id, children }: { id: string; children: ReactNode }) => <div id={id} className="scroll-mt-20 empty:hidden">{children}</div>;

const Settings = () => {
  const q = useFinance<SettingsData>("settings.get");
  const { hash } = useLocation();
  // A link to a section (/settings#ai, or the list on top): the panels above load at their own pace and push the
  // target down, so scroll again a little later (unless the user scrolled meanwhile).
  useEffect(() => {
    const id = hash.slice(1);
    if (!q.data || !id) return;
    const go = () => document.getElementById(id)?.scrollIntoView({ block: "start" });
    go();
    let moved = false;
    const stop = () => { moved = true; };
    window.addEventListener("wheel", stop, { once: true });
    window.addEventListener("touchmove", stop, { once: true });
    const timers = [300, 900].map((ms) => window.setTimeout(() => { if (!moved) go(); }, ms));
    return () => { timers.forEach(clearTimeout); window.removeEventListener("wheel", stop); window.removeEventListener("touchmove", stop); };
  }, [q.data === undefined, hash]); // eslint-disable-line react-hooks/exhaustive-deps -- not again when the settings are refreshed
  return (
    <Page title={t("settings.title")} subtitle={t("settings.subtitle")}>
      <div className="space-y-4">
        <SectionList />
        <Section id="appearance"><AppearancePanel /></Section>
        <QueryState query={q} loading={<LoadingRows rows={8} />}>{(data) => (
          <>
            {/* The public demo has no app lock, backups, AI key, AI apps or updates: those need the desktop app. */}
            {!__DEMO__ && (
              <>
                <Section id="lock"><AppLockPanel /></Section>
                <Section id="backups"><BackupPanel /></Section>
              </>
            )}
            <Section id="data"><DataPanel names={data.settings.own_names ?? []} /></Section>
            <Section id="notifications"><NotificationsPanel data={data} /></Section>
            {__DEMO__ ? <DemoDesktopOnly /> : (
              <>
                <Section id="ai"><AiPanel /></Section>
                <Section id="mcp"><McpPanel /></Section>
                <Section id="updates"><UpdatePanel /></Section>
              </>
            )}
            <Section id="delete"><DeletePanel /></Section>
          </>
        )}</QueryState>
      </div>
    </Page>
  );
};

/** In-app notifications are always on; the desktop app also shows them as system notifications while it runs. */
function NotificationsPanel({ data }: { data: SettingsData }) {
  const s = data.settings;
  const set = useFinanceMutation("settings.set");
  const { toast } = useToast();

  const save = (key: string, value: unknown, label: string) =>
    set.mutate({ key, value }, {
      onSuccess: () => toast({ title: t("settings.saved", { label }) }),
      onError: (e) => toast({ title: t("settings.notSaved", { label }), description: e.message, variant: "destructive" }),
    });

  return (
    <Panel title={t("settings.notifications")} description={t("settings.notificationsText")}>
      <div className="divide-y divide-border">
        <SettingRow id="set-report" title={t("settings.monthlyReportText")}>
          <Switch id="set-report" checked={s.monthly_report_enabled !== false}
            onCheckedChange={(v) => save("monthly_report_enabled", v, t("settings.monthlyReport"))} />
        </SettingRow>
        <SettingRow id="set-insights" title={t("settings.insightsTitle")} hint={t("settings.insightsHint")}>
          <Switch id="set-insights" aria-describedby="set-insights-hint" checked={s.insights_enabled === true}
            onCheckedChange={(v) => save("insights_enabled", v, t("settings.insights"))} />
        </SettingRow>
      </div>
    </Panel>
  );
}

/** One settings line: the label (and a hint) on the left, its control on the right; the label names the control. */
function SettingRow({ id, title, hint, compact = false, children }: { id: string; title: string; hint?: string; compact?: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex items-start justify-between gap-4", compact ? "py-3" : "py-4", "first:pt-0 last:pb-0")}>
      <div className="min-w-0">
        <label htmlFor={id} className="cursor-pointer text-sm font-medium">{title}</label>
        {hint && <p id={`${id}-hint`} className="mt-0.5 text-sm text-muted-foreground">{hint}</p>}
      </div>
      <div className="shrink-0 pt-0.5">{children}</div>
    </div>
  );
}

/** Demo only: one line where the desktop-only panels would be. */
function DemoDesktopOnly() {
  return (
    <Panel title={t("demo.desktopTitle")} description={t("demo.desktopText")}>
      <Button asChild><a href={DOWNLOAD_URL} target="_blank" rel="noreferrer"><Download /> {t("demo.download")}</a></Button>
    </Panel>
  );
}

/** Backups (server/backup.ts): made every day on this computer; "Back up now" and the folder. */
function BackupPanel() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["backup-status"], queryFn: () => backupCall<BackupStatus>({ action: "status" }) });
  const [busy, setBusy] = useState(false);
  /** Restore or Move: a file dialog is open, or the app is about to restart. */
  const [step, setStep] = useState<null | "choosing" | "restarting">(null);
  const [backedUp, setBackedUp] = useState(false);
  const [pick, setPick] = useState("");
  /** A move into a cloud-synced folder: the server waits for a second yes (move_confirm). */
  const [cloudMove, setCloudMove] = useState<{ cloud: string; target: string } | null>(null);
  const last = status.data?.backups[0];
  const note = status.data?.last_start;
  const chosen = pick || last?.name || "";

  // Restore and Move restart the app; the server answers first, then this window closes.
  const restart = async (body: Record<string, unknown>, choosing = false) => {
    if (choosing) setStep("choosing");
    let restarting = false;
    try {
      const r = await askInDialog(body);
      restarting = !!r.restarting;
      if (r.cloud && r.target) setCloudMove({ cloud: r.cloud, target: r.target });
    } catch (e) {
      toast({ title: e instanceof Error ? e.message : String(e), variant: "destructive" });
    }
    setStep(restarting ? "restarting" : null);
  };

  const backupNow = async () => {
    setBusy(true);
    try {
      await backupCall({ action: "now" });
      setBackedUp(true);
      toast({ title: t("settings.backupDone") });
      qc.invalidateQueries({ queryKey: ["backup-status"] });
    } catch (e) {
      toast({ title: t("settings.backupFailed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t("settings.backups")} description={t("settings.backupsText")}>
      {(note?.restored || note?.failed) && (
        <p role="status" className={cn("mb-3 rounded-md px-3 py-2 text-sm", note.failed ? "bg-destructive/10 text-destructive" : "bg-secondary")}>
          {note.restored ? t("settings.restoredFrom", { name: note.restored }) : [note.file, translateApiError(note.failed)].filter(Boolean).join(": ")}
        </p>
      )}
      {status.data?.backup_failed && !backedUp && (
        <p role="status" className="mb-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {t(status.data.backup_failed === "disk_full" ? "settings.backupsDiskFull" : "settings.backupsFailed", { button: t("settings.backupNow") })}
        </p>
      )}
      {step && <p role="status" className="mb-3 rounded-md bg-secondary px-3 py-2 text-sm">{t(step === "choosing" ? "settings.dialogOpen" : "settings.restarting")}</p>}
      <ul className="divide-y divide-border">
        <ActionRow title={t("settings.backupNow")}
          text={last ? t("settings.lastBackup", { date: formatDate(last.created, true), count: status.data?.backups.length ?? 0 }) : t("settings.noBackupYet")}>
          <Button variant="outline" onClick={backupNow} disabled={busy || !status.data}>
            {busy ? <Loader2 className="animate-spin" /> : <HardDriveDownload />} {t("settings.backupNow")}
          </Button>
        </ActionRow>
        {status.data?.can_restore && (
          <ActionRow title={t("settings.restore")} text={t("settings.restoreText")}>
            <div className="flex flex-wrap items-center gap-2">
              {status.data.backups.length > 0 && (
                <>
                  <label htmlFor="restore-pick" className="sr-only">{t("settings.restorePick")}</label>
                  <select id="restore-pick" value={chosen} onChange={(e) => setPick(e.target.value)}
                    className="h-10 rounded-sm border border-input bg-background px-3 text-sm">
                    {status.data.backups.map((b) => <option key={b.name} value={b.name}>{formatDate(b.created, true)}</option>)}
                  </select>
                  <ConfirmAction
                    trigger={<Button variant="outline" disabled={!!step || !chosen}><History /> {t("settings.restoreButton")}</Button>}
                    title={t("settings.restoreConfirmTitle")} description={t("settings.restoreConfirmText")}
                    confirmLabel={t("settings.restoreButton")} onConfirm={() => void restart({ action: "restore", name: chosen })} />
                </>
              )}
              <ConfirmAction
                trigger={<Button variant="outline" disabled={!!step}>{t("settings.restoreFile")}</Button>}
                title={t("settings.restoreConfirmTitle")} description={t("settings.restoreConfirmText")}
                confirmLabel={t("settings.restoreFile")} onConfirm={() => void restart({ action: "restore" }, true)} />
            </div>
          </ActionRow>
        )}
        {status.data && (
          <ActionRow title={t("settings.dataFolder")}
            text={<><span className="break-all">{status.data.data_dir}</span>{status.data.outside_profile && <span className="mt-1 block">{t("settings.outsideProfile")}</span>}</>}>
            <div className="flex flex-wrap gap-2">
              {status.data.can_reveal && (
                <Button variant="outline" onClick={() => backupCall({ action: "reveal" }).catch((e: Error) => toast({ title: t("settings.failed"), description: e.message, variant: "destructive" }))}>
                  <FolderOpen /> {t("settings.openDataFolder")}
                </Button>
              )}
              {status.data.can_move && (
                <ConfirmAction
                  trigger={<Button variant="outline" disabled={!!step}><FolderInput /> {t("settings.moveData")}</Button>}
                  title={t("settings.moveConfirmTitle")} description={t("settings.moveConfirmText")}
                  confirmLabel={t("settings.moveData")} onConfirm={() => void restart({ action: "move" }, true)} />
              )}
              <AlertDialog open={!!cloudMove} onOpenChange={(open) => { if (!open) setCloudMove(null); }}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t("settings.moveCloudTitle", { cloud: cloudMove?.cloud ?? "" })}</AlertDialogTitle>
                    <AlertDialogDescription>{t("settings.moveCloudText", { cloud: cloudMove?.cloud ?? "", folder: cloudMove?.target ?? "" })}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void restart({ action: "move_confirm" })} className="bg-destructive text-destructive-foreground hover:brightness-110">
                      {t("settings.moveCloudConfirm")}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </ActionRow>
        )}
      </ul>
    </Panel>
  );
}

/** The user's name as the banks write it: finds transfers between own accounts, and goes to the AI provider when it sorts transactions. */
function OwnNames({ names }: { names: string[] }) {
  const saved = names.join("\n");
  const [text, setText] = useState(saved);
  const save = useFinanceMutation("settings.set");
  const { toast } = useToast();
  const changed = namesFrom(text).join("\n") !== saved;
  return (
    <form className="flex flex-col gap-3 py-4 first:pt-0" onSubmit={(e) => {
      e.preventDefault();
      save.mutate({ key: "own_names", value: namesFrom(text) }, {
        onSuccess: () => { setText(namesFrom(text).join("\n")); toast({ title: t("plan.changesSaved") }); },
        onError: (err) => toast({ title: t("plan.notSaved"), description: err.message, variant: "destructive" }),
      });
    }}>
      <div className="max-w-prose">
        <p className="font-medium leading-snug">{t("settings.ownNames")}</p>
        <p id="own-names-text" className="mt-1 text-sm text-muted-foreground">{t("settings.ownNamesText")}</p>
      </div>
      <Field id="own-names" label={t("settings.ownNamesLabel")} className="max-w-sm">
        <Textarea id="own-names" rows={2} value={text} maxLength={420} autoComplete="name" spellCheck={false} aria-describedby="own-names-text" onChange={(e) => setText(e.target.value)} />
      </Field>
      <div><Button type="submit" variant="outline" disabled={!changed || save.isPending}>{save.isPending && <Loader2 className="animate-spin" />}{t("common.save")}</Button></div>
    </form>
  );
}

function DataPanel({ names }: { names: string[] }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const onboarding = useOnboarding();

  const exportData = async () => {
    setBusy(true);
    try {
      const data = await finance("data.export");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `kontomate-export-${todayIso()}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      toast({ title: t("settings.exportFailed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t("settings.yourData")}>
      <DataSafetySection className="border-b border-border pb-6" />
      <div className="divide-y divide-border pt-6">
        <OwnNames key={names.join("|")} names={names} />
        <ul className="divide-y divide-border pt-4">
          {onboarding.data && <GuideSettings status={onboarding.data} />}
          {onboarding.data && <DemoDataSettings status={onboarding.data} />}
          <ActionRow title={t("settings.export")} text={t("settings.exportText")}>
            <Button variant="outline" onClick={exportData} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Download />} {t("settings.download")}</Button>
          </ActionRow>
        </ul>
      </div>
    </Panel>
  );
}

/** Deletes everything after a typed word, and the backups too when asked. */
function DeletePanel() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const refresh = useRefreshFinance();
  const [confirm, setConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [backupsToo, setBackupsToo] = useState(false);
  const [busy, setBusy] = useState(false);
  // With the app lock on, deleting everything also needs its password (routes.ts, data-delete).
  const lockOn = useLockStatus().data?.enabled === true;
  const copies = useQuery({ queryKey: ["backup-status"], queryFn: () => backupCall<BackupStatus>({ action: "status" }), enabled: !__DEMO__ }).data?.copies ?? 0;

  const deleteAll = async () => {
    setBusy(true);
    try {
      const r = await apiPost<{ copies_left?: number }>(config.routes.dataDelete, { confirm: DELETE_TOKEN, ...(lockOn ? { password } : {}), ...(backupsToo ? { backups: true } : {}) });
      toast({ title: t("settings.deleted"), description: r.copies_left === undefined ? undefined : t("settings.deletedText", { count: r.copies_left }) });
      setConfirm("");
      setPassword("");
      setBackupsToo(false);
      refresh();
      qc.invalidateQueries({ queryKey: ["backup-status"] });
    } catch (e) {
      toast({ title: t("settings.deleteFailed"), description: e instanceof Error ? e.message : "", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="space-y-4 rounded-lg border border-destructive/40 bg-card p-4 sm:p-5" onSubmit={(e) => { e.preventDefault(); void deleteAll(); }}>
      <div className="max-w-prose">
        <h2 className="text-[17px] font-semibold leading-tight text-destructive">{t("settings.deleteAllTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.deleteAllText")}</p>
      </div>
      {!__DEMO__ && (
        <div className="flex max-w-prose items-start gap-3">
          <Checkbox id="del-backups" checked={backupsToo} onCheckedChange={(v) => setBackupsToo(v === true)} className="mt-0.5" aria-describedby="del-backups-text" />
          <div>
            <label htmlFor="del-backups" className="cursor-pointer text-sm font-medium">{t("settings.deleteBackupsToo")}</label>
            <p id="del-backups-text" className="mt-0.5 text-sm text-muted-foreground" aria-live="polite">
              {backupsToo ? t("settings.deleteBackupsGone", { count: copies }) : `${t("settings.deleteAllBackup")}${copies ? ` ${t("settings.deleteCopiesStay", { count: copies })}` : ""}`}
            </p>
          </div>
        </div>
      )}
      <div className="max-w-sm">
        <Field id="del" label={t("settings.typeToConfirm", { word: t("settings.deleteWord") })}>
          <Input id="del" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
        </Field>
        {lockOn && (
          <Field id="del-password" label={t("settings.deletePassword")} className="mt-3">
            <Input id="del-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </Field>
        )}
      </div>
      <Button type="submit" variant="destructive" disabled={confirm.trim().toUpperCase() !== t("settings.deleteWord").toUpperCase() || (lockOn && !password) || busy}>
        {busy ? <Loader2 className="animate-spin" /> : <Trash2 />} {t("settings.deleteAll")}
      </Button>
    </form>
  );
}

export default Settings;
