import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, Copy, Loader2, Lock, LockOpen } from "lucide-react";
import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Panel } from "@/components/finance/ui";
import { ActionRow } from "@/components/ActionRow";
import { Logo } from "@/components/Logo";
import { useToast } from "@/hooks/use-toast";
import { LOCKED_EVENT } from "@/lib/api";
import { t, type MessageKey } from "@/i18n";
import { APP_NAME } from "@/lib/app";
import { LOCK_KEY, lockCall, useLockStatus, type LockStatus } from "@/lib/app-lock";
import { updateCall } from "@/lib/update-status";
import { cn } from "@/lib/utils";

/**
 * The optional app lock (server/lock.ts). The server enforces it: while locked, every /api/* route but
 * /api/lock answers 423. This file shows the lock screen, locks after the chosen idle minutes, and holds the
 * Settings panel. Off by default.
 */
const IDLE_CHOICES = [0, 1, 5, 10, 15, 30, 60];
const ACTIVITY = ["mousemove", "mousedown", "keydown", "touchstart", "wheel"] as const;
const TICK = 15_000;

/** Shows the lock screen while the app is locked. The page stays behind it, hidden: a half-filled form is still there afterwards. */
export function LockGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const status = useLockStatus();
  const locked = status.data?.locked === true;
  // A start with the lock on loads nothing of the app before the first unlock.
  const [opened, setOpened] = useState(false);
  useEffect(() => { if (!status.isLoading && !locked) setOpened(true); }, [status.isLoading, locked]);

  // A 423 from any request (the server locked by itself) shows the lock screen.
  useEffect(() => {
    const onLocked = () => qc.setQueryData<LockStatus>(LOCK_KEY, (s) => (s ? { ...s, locked: true } : s));
    window.addEventListener(LOCKED_EVENT, onLocked);
    return () => window.removeEventListener(LOCKED_EVENT, onLocked);
  }, [qc]);

  useIdleLock(status.data && !locked ? status.data.idle_minutes : 0);

  if (status.isLoading) return null;
  return (
    <>
      {(opened || !locked) && <div className={cn("contents", locked && "invisible")}>{children}</div>}
      {locked && <LockScreen folder={status.data?.folder} />}
    </>
  );
}

/** Locks after `minutes` without mouse, keyboard or touch (0 = never). */
function useIdleLock(minutes: number) {
  const qc = useQueryClient();
  const last = useRef(Date.now());
  useEffect(() => {
    if (!minutes) return;
    last.current = Date.now();
    const seen = () => { last.current = Date.now(); };
    ACTIVITY.forEach((e) => window.addEventListener(e, seen, { passive: true }));
    const timer = window.setInterval(async () => {
      const idle = Date.now() - last.current;
      // The server locks by itself after the same time without a request, and typing sends none: any request tells it that someone is here.
      if (idle < TICK) await updateCall({ action: "status" }).catch(() => {});
      if (idle < minutes * 60_000) return;
      try { qc.setQueryData(LOCK_KEY, await lockCall({ action: "lock" })); } catch { /* the server locks by itself too */ }
    }, TICK);
    return () => {
      ACTIVITY.forEach((e) => window.removeEventListener(e, seen));
      window.clearInterval(timer);
    };
  }, [minutes, qc]);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : t("api.unavailable");
}

/** Covers the whole window, open dialogs and toasts included, and keeps the keyboard inside. */
function LockScreen({ folder }: { folder?: string }) {
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  return (
    <AlertDialog.Root open>
      <AlertDialog.Portal>
        <AlertDialog.Content className="fixed inset-0 z-[200] overflow-y-auto bg-background focus:outline-none"
          onEscapeKeyDown={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => { e.preventDefault(); document.getElementById("unlock-password")?.focus(); }}
          onCloseAutoFocus={(e) => { e.preventDefault(); before?.focus?.(); }}>
          <div className="flex min-h-full items-center justify-center p-4"><LockForm folder={folder} /></div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/** The data folder's path, for whoever forgot the password: a locked app can't open the folder itself. */
function LockFolder({ folder }: { folder: string }) {
  const path = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(folder);
      setCopied(true);
    } catch {
      if (path.current) window.getSelection()?.selectAllChildren(path.current); // ready for Ctrl+C
    }
  };
  return (
    <div className="space-y-2 text-center">
      <code ref={path} className="block select-text break-all rounded-md bg-secondary px-3 py-2 text-left text-xs">{folder}</code>
      <Button type="button" variant="ghost" size="sm" onClick={copy}>{copied ? <Check /> : <Copy />} {t(copied ? "lock.folderCopied" : "lock.copyFolder")}</Button>
    </div>
  );
}

export function LockForm({ folder }: { folder?: string }) {
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setBusy(true);
    setError("");
    try {
      const s = await lockCall({ action: "unlock", password });
      setPassword("");
      qc.setQueryData(LOCK_KEY, s);
      // Requests refused while locked run again.
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== LOCK_KEY[0] });
    } catch (err) {
      setError(errorText(err));
      setPassword("");
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="card-soft w-full max-w-sm space-y-5 rounded-lg border bg-card p-6">
      <div className="flex flex-col items-center gap-3 text-center">
        <Logo className="h-10 w-10" />
        <AlertDialog.Title className="text-xl font-semibold tracking-tight">{t("lock.title", { app: APP_NAME })}</AlertDialog.Title>
        <AlertDialog.Description className="text-sm text-muted-foreground">{t("lock.text")}</AlertDialog.Description>
      </div>
      <Field id="unlock-password" label={t("lock.password")} error={error || undefined}>
        <Input id="unlock-password" ref={input} type="password" autoComplete="current-password" value={password}
          onChange={(e) => setPassword(e.target.value)} aria-invalid={!!error}
          aria-describedby={error ? "unlock-password-error" : undefined} />
      </Field>
      <Button type="submit" className="w-full" disabled={busy || !password}>
        {busy ? <Loader2 className="animate-spin" /> : <LockOpen />} {t("lock.unlock")}
      </Button>
      <p className="text-center text-xs text-muted-foreground">{t("lock.forgot")}</p>
      {folder && <LockFolder folder={folder} />}
    </form>
  );
}

function IdleSelect({ id, value, onChange }: { id: string; value: number; onChange: (v: number) => void }) {
  return (
    <select id={id} aria-label={t("lock.idle")} value={value} onChange={(e) => onChange(Number(e.target.value))}
      className="h-10 w-full rounded-sm border border-input bg-background px-3 text-sm">
      {IDLE_CHOICES.map((m) => (
        <option key={m} value={m}>{m === 0 ? t("lock.idleNever") : t("lock.idleMinutes", { count: m })}</option>
      ))}
    </select>
  );
}

type Mode = null | "set" | "change" | "remove";

/** Settings → App lock. */
export function AppLockPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const status = useLockStatus();
  const [mode, setMode] = useState<Mode>(null);
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [idle, setIdle] = useState(15);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const s = status.data;

  const reset = useCallback(() => { setMode(null); setCurrent(""); setPassword(""); setRepeat(""); setError(""); }, []);

  const run = async (body: Record<string, unknown>, done: MessageKey) => {
    setBusy(true);
    setError("");
    try {
      qc.setQueryData(LOCK_KEY, await lockCall(body));
      toast({ title: t(done) });
      reset();
    } catch (e) {
      if (mode) setError(errorText(e));
      else toast({ title: t("common.notSaved"), description: errorText(e), variant: "destructive" }); // the idle minutes have no form
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mode === "remove") return run({ action: "remove", current }, "lock.removed");
    if (password !== repeat) { setError(t("lock.mismatch")); return; }
    return run({ action: "set", password, current: mode === "change" ? current : undefined, idle_minutes: mode === "set" ? idle : s?.idle_minutes ?? 0 },
      mode === "set" ? "lock.turnedOn" : "lock.changed");
  };

  if (!s) return null;
  return (
    <Panel title={t("lock.settingsTitle")} description={t("lock.settingsText")}>
      {mode ? (
        <form onSubmit={submit} className="max-w-sm space-y-4">
          {mode !== "set" && (
            <Field id="lock-current" label={t("lock.currentPassword")}>
              <Input id="lock-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
            </Field>
          )}
          {mode !== "remove" && (
            <>
              <Field id="lock-new" label={t("lock.newPassword")} hint={t("lock.passwordHint")}>
                <Input id="lock-new" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              <Field id="lock-repeat" label={t("lock.repeatPassword")}>
                <Input id="lock-repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
              </Field>
            </>
          )}
          {mode === "set" && (
            <Field id="lock-idle-new" label={t("lock.idle")}>
              <IdleSelect id="lock-idle-new" value={idle} onChange={setIdle} />
            </Field>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant={mode === "remove" ? "destructive" : "default"} disabled={busy}>
              {busy && <Loader2 className="animate-spin" />}
              {t(mode === "set" ? "lock.turnOn" : mode === "change" ? "lock.change" : "lock.turnOff")}
            </Button>
            <Button type="button" variant="ghost" onClick={reset}>{t("common.cancel")}</Button>
          </div>
        </form>
      ) : s.enabled ? (
        <ul className="divide-y divide-border">
          <ActionRow title={t("lock.on")} text={t("lock.onText")}>
            <Button variant="outline" onClick={() => lockCall({ action: "lock" }).then((d) => qc.setQueryData(LOCK_KEY, d))
              .catch((e) => toast({ title: t("settings.failed"), description: errorText(e), variant: "destructive" }))}>
              <Lock /> {t("lock.lockNow")}
            </Button>
          </ActionRow>
          <ActionRow title={t("lock.idle")} text={t("lock.idleText")}>
            <div className="w-44">
              <IdleSelect id="lock-idle" value={s.idle_minutes}
                onChange={(v) => run({ action: "idle", idle_minutes: v }, "lock.saved")} />
            </div>
          </ActionRow>
          <ActionRow title={t("lock.changeTitle")} text={t("lock.changeText")}>
            <Button variant="outline" onClick={() => setMode("change")}>{t("lock.change")}</Button>
          </ActionRow>
          <ActionRow title={t("lock.turnOffTitle")} text={t("lock.turnOffText")}>
            <Button variant="outline" onClick={() => setMode("remove")}>{t("lock.turnOff")}</Button>
          </ActionRow>
        </ul>
      ) : (
        <ul className="divide-y divide-border">
          <ActionRow title={t("lock.off")} text={t("lock.offText")}>
            <Button variant="outline" onClick={() => setMode("set")}><Lock /> {t("lock.turnOn")}</Button>
          </ActionRow>
        </ul>
      )}
    </Panel>
  );
}
