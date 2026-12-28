/**
 * The app's /api/* routes, answered on this computer. Shared by the desktop app (http.ts) and, later, the
 * in-browser public demo, so the two can't drift apart.
 *
 * Each handler gets the parsed JSON body and returns [status, body]. Business logic stays in SQL (db.finance).
 * There is no login: the app runs for the one person at this computer (http.ts checks the local token).
 */
import type { Db } from "./db";
import { apiErrorCode } from "./db";
import fs from "node:fs";
import path from "node:path";
import { allCopies, backupNow, listBackups } from "./backup";
import { requestRestore } from "./restore";
import { checkMoveTarget, cloudFolder, moveAppDir, same } from "./datadir";
import type { DesktopHooks, StartNote } from "./datadir";
import { removeTree, writeFileSafe } from "./files";
import type { UpdateHooks } from "./update";
import { LockError, type AppLock } from "./lock";
import { exportAll } from "./export";
import { AiConfigError, type AiSettings } from "./ai/config";
import { AiError, createAi, type Ai } from "./ai/client";
import { ImportError, extractRows } from "./ai/import";
import { AssistantError, ask } from "./ai/assistant";
import { categorizeNow } from "./ai/categorize";
import { connectionFailure, type Connections } from "./connections/service";
import { KeyError } from "./connections/keys";
import { MCP_TOOLS } from "./mcp/tools";

export type Body = Record<string, unknown>;
export type Result = [number, unknown];
export type Handler = (body: Body) => Promise<Result>;

const METHOD = /^[a-z_]{1,40}\.[a-z_]{1,40}$/;
/** Fixed token the app sends for "delete all" (the confirmation word is translated, the token is not). */
const DELETE_TOKEN = "ИЗТРИЙ";

/** What Settings has to tell the user about their files. */
export interface Health {
  /** The last backup didn't work: "disk_full" or "failed". */
  backup_failed?: string;
  /** Windows: the folder isn't inside the user's own, so other accounts on this computer may read it. */
  outside_profile?: boolean;
}

/** A request that waits for a file dialog is answered after this; the page then asks again ({ action: "wait" }). */
const DIALOG_WAIT_MS = 20_000;

export interface RouteDeps {
  db: Db;
  /** The user's own AI connection (Settings → AI); absent in the demo. */
  ai?: AiSettings;
  /** Banks and platforms with the user's own keys; absent in the demo. */
  connections?: Connections;
  /** Makes the client for a config (tests pass a fake). */
  makeAi?: typeof createAi;
  /** Where the data and backups live; absent in the in-browser demo. */
  files?: { appDir: string; backupDir: string; reveal?: (path: string) => void; desktop?: DesktopHooks; note?: StartNote; health?: Health };
  /** The optional app lock (server/lock.ts); absent in the demo. */
  lock?: AppLock;
  /** How AI apps start the MCP bridge (Settings → Connect to AI apps); absent in the demo. */
  mcp?: { command: string; args: string[]; env?: Record<string, string> };
  /** Updates from GitHub Releases (desktop app only). */
  update?: { current: UpdateHooks | null };
  /** This app's version: a backup from a newer one is refused. */
  version?: string;
  /** After the page has called a method of api.finance, or has deleted everything ("data.delete_all"). */
  onCall?: (method: string, params: Body) => Promise<void>;
  dialogWaitMs?: number;
  log?: (msg: string) => void;
}

export function createRoutes({ db, files, lock, ai: aiSettings, connections, mcp, update, version = "", onCall, dialogWaitMs = DIALOG_WAIT_MS, makeAi = createAi, log = () => {} }: RouteDeps): Record<string, Handler> {
  const ok = (body: unknown = { ok: true }): Result => [200, body];
  const fail = (code: string, status = 400): Result => [status, { error: code }];
  /** The code of a plain Error ("restore_too_big"). What the system says about a file or folder goes to the log: then `other`. */
  const codeOr = (e: unknown, start: string, other: string): string => {
    const said = e instanceof Error ? e.message : String(e);
    if (said.startsWith(start)) return said;
    log(`${other}: ${said}`);
    return other;
  };
  /** The AI client, or ai_not_configured. Errors from the provider become their codes (502). */
  const withAi = async (run: (ai: Ai) => Promise<unknown>): Promise<Result> => {
    const cfg = await aiSettings?.get();
    if (!cfg) return fail("ai_not_configured");
    try {
      return ok(await run(makeAi(cfg)));
    } catch (e) {
      if (e instanceof ImportError || e instanceof AssistantError) return fail(e.message);
      if (e instanceof AiError) { log(`ai: ${e.message}`); return fail(e.code, 502); }
      throw e;
    }
  };

  /** A move into a cloud-synced folder waits here for the user's second yes (move_confirm), at most 5 minutes. */
  let pendingMove: { target: string; expires: number } | null = null;

  /**
   * The user may look for their file for minutes, longer than a page waits for an answer. The dialog's outcome is
   * kept until the page fetches it; while it is open there is no second one.
   */
  let dialog: { answer: Promise<Result>; open: boolean } | null = null;
  const inDialog = (work: () => Promise<Result>): Promise<Result> => {
    if (!dialog?.open) {
      const d = { answer: work().finally(() => { d.open = false; }), open: true };
      d.answer.catch(() => {}); // reported to the page when it asks
      dialog = d;
    }
    return dialogAnswer();
  };
  const dialogAnswer = async (): Promise<Result> => {
    const d = dialog;
    if (!d) return ok({ cancelled: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = new Promise<null>((r) => { timer = setTimeout(() => r(null), dialogWaitMs); });
    try {
      const answer = await Promise.race([d.answer, waiting]);
      if (answer && dialog === d) dialog = null;
      return answer ?? ok({ waiting: true });
    } catch (e) {
      if (dialog === d) dialog = null;
      throw e;
    } finally { clearTimeout(timer); }
  };

  const routes: Record<string, Handler> = {
    // --- The optional app lock (server/lock.ts): the only route that answers while the app is locked ---
    "POST /api/lock": async (b) => {
      if (!lock) return ok({ enabled: false, locked: false, idle_minutes: 0, wait_seconds: 0 });
      try {
        switch (b.action) {
          case "status": break;
          case "lock": lock.lock(); break;
          case "unlock": await lock.unlock(b.password); break;
          case "set":
            if (lock.isLocked()) return fail("app_locked", 423);
            await lock.set(b.password, b.current, b.idle_minutes); break;
          case "idle":
            if (lock.isLocked()) return fail("app_locked", 423);
            lock.setIdle(b.idle_minutes); break;
          case "remove":
            if (lock.isLocked()) return fail("app_locked", 423);
            await lock.remove(b.current); break;
          default: return fail("invalid_action");
        }
      } catch (e) {
        if (e instanceof LockError) return fail(e.message);
        throw e;
      }
      return ok({ ...lock.status(), folder: files?.appDir }); // for whoever forgot the password
    },

    // --- The app itself (business logic in SQL) ---
    "POST /api/finance": async (b) => {
      if (typeof b.method !== "string" || !METHOD.test(b.method)) return fail("invalid_method");
      const params = b.params ?? {};
      if (typeof params !== "object" || params === null || Array.isArray(params)) return fail("invalid_params");
      const result = b.method === "data.export" ? await exportAll(db) : await db.finance(b.method, params as Body);
      await onCall?.(b.method, params as Body);
      return ok(result);
    },
    // --- MCP (server/mcp/): AI apps on this computer, through the bridge (`--mcp`). Only the fixed tools of
    // mcp/tools.ts; the ones that change data only while the owner allows it (setting mcp_writes). ---
    "POST /api/mcp": async (b) => {
      const settings = (await db.finance("settings.get", {})) as { settings?: Record<string, unknown> };
      const writes = settings.settings?.mcp_writes === true;
      switch (b.action) {
        case "info": return ok({ available: !!mcp, command: mcp?.command ?? null, args: mcp?.args ?? [], env: mcp?.env ?? {}, writes, tools: MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, write: !!t.write })) });
        case "tools": return ok({ tools: MCP_TOOLS.filter((t) => writes || !t.write).map(({ name, title, description, inputSchema, write }) => ({ name, title, description, inputSchema, write: !!write })) });
        case "call": {
          const tool = MCP_TOOLS.find((t) => t.name === b.name);
          if (!tool) return fail("unknown_tool");
          if (tool.write && !writes) return fail("mcp_writes_off", 403);
          const args = b.arguments && typeof b.arguments === "object" && !Array.isArray(b.arguments) ? (b.arguments as Body) : {};
          const [method, params] = tool.run(args);
          return ok(await db.finance(method, params));
        }
        default: return fail("invalid_action");
      }
    },
    "POST /api/data-delete": async (b) => {
      if (b.confirm !== DELETE_TOKEN) return fail("confirm_delete");
      // With the app lock on, deleting needs its password too: an open, unlocked window (or a program holding the
      // local token) alone can't wipe the data.
      if (lock?.status().enabled) {
        try { await lock.unlock(b.password); } catch (e) { if (e instanceof LockError) return fail(e.message); throw e; }
      }
      // A backup first, kept apart from the daily rotation, so Restore can bring the data back. Not when the user
      // wants the backups gone too: then nothing is left to restore.
      const backupsToo = b.backups === true;
      if (files && !backupsToo) await backupNow(db, files.backupDir, "-before-delete");
      await connections?.forgetAll(); // close the bank consents and forget every key first
      const result = await db.internal("data.delete_all", { confirm: b.confirm });
      if (files && backupsToo) for (const copy of allCopies(files.backupDir)) removeTree(copy);
      await onCall?.("data.delete_all", {});
      return ok({ ...(result as object), ...(files ? { copies_left: allCopies(files.backupDir).length } : {}) });
    },

    // --- Backups (server/backup.ts): status, back up now, show the folder ---
    // --- Updates (electron/updater.ts): status, check now, the switch, restart to install ---
    "POST /api/update": async (b) => {
      const u = update?.current;
      if (!u) return ok({ state: "unsupported" });
      if (b.action === "check") return ok(await u.check());
      if (b.action === "set") {
        if (typeof b.enabled !== "boolean") return fail("invalid_input");
        u.setEnabled(b.enabled);
        return ok(u.status());
      }
      if (b.action === "install") { setTimeout(() => u.install(), 300); return ok({ restarting: true }); }
      if (b.action !== "status") return fail("invalid_action");
      return ok(u.status());
    },

    "POST /api/backup": async (b) => {
      if (!files) return fail("not_available");
      if (b.action === "now") {
        const file = (await backupNow(db, files.backupDir)).split(/[\\/]/).pop();
        delete files.health?.backup_failed;
        return ok({ file });
      }
      if (b.action === "reveal") { files.reveal?.(files.appDir); return ok(); }
      const desktop = files.desktop;
      if (b.action === "wait") return dialogAnswer();
      if (b.action === "restore") {
        // A backup from the list (by name), or a file the user picks. The app restarts to load it.
        if (!desktop) return fail("not_available");
        const restore = (file: string): Result => {
          try { requestRestore(files.appDir, file, version); } catch (e) { return fail(codeOr(e, "restore_", "restore_failed")); }
          setTimeout(() => desktop.restart(), 300);
          return ok({ restarting: true });
        };
        if (typeof b.name !== "string") return inDialog(async () => {
          const file = await desktop.pickFile();
          return file ? restore(file) : ok({ cancelled: true });
        });
        const hit = listBackups(files.backupDir).find((x) => x.name === b.name);
        return hit ? restore(hit.file) : fail("restore_file_missing");
      }
      if (b.action === "move" || b.action === "move_confirm") {
        if (!desktop) return fail("not_available");
        const from = files.appDir;
        const move = (target: string): Result => {
          setTimeout(() => desktop.restart(() => {
            try { moveAppDir(desktop.baseDir, from, target); } catch (e) {
              writeFileSafe(path.join(from, "move-error"), codeOr(e, "move_", "move_copy_failed"));
            }
          }), 300);
          return ok({ restarting: true, target });
        };
        const cant = (e: unknown): Result => fail(codeOr(e, "move_", "move_copy_failed"));
        const p = pendingMove;
        pendingMove = null;
        if (b.action === "move_confirm") {
          // The folder the user already picked, after they agreed to a cloud-synced place.
          if (!p || Date.now() > p.expires) return fail("move_expired");
          try { checkMoveTarget(from, p.target, desktop.baseDir); } catch (e) { return cant(e); }
          return move(p.target);
        }
        return inDialog(async () => {
          const chosen = await desktop.pickFolder();
          if (!chosen) return ok({ cancelled: true });
          let target = chosen;
          try {
            // An empty folder, the default place or the current one is used as it is; otherwise a KontoMate folder inside.
            const asIs = !fs.existsSync(chosen) || fs.readdirSync(chosen).length === 0 || same(chosen, desktop.baseDir) || same(chosen, from);
            if (!asIs) target = path.join(chosen, "KontoMate");
            checkMoveTarget(from, target, desktop.baseDir);
          } catch (e) { return cant(e); }
          const cloud = cloudFolder(target);
          if (!cloud) return move(target);
          pendingMove = { target, expires: Date.now() + 5 * 60_000 };
          return ok({ cloud, target });
        });
      }
      if (b.action !== "status") return fail("invalid_action");
      return ok({
        data_dir: files.appDir,
        backups: listBackups(files.backupDir).map(({ name, size, created }) => ({ name, size, created })),
        can_reveal: !!files.reveal,
        can_restore: !!desktop,
        can_move: !!desktop,
        last_start: files.note ?? {},
        copies: allCopies(files.backupDir).length,
        ...files.health,
      });
    },

    // --- AI with the user's own key (server/ai/) ---
    "POST /api/ai": async (b) => {
      if (!aiSettings) return ok({ configured: false, available: false });
      try {
        switch (b.action) {
          case "status": return ok(await aiSettings.status());
          case "set": return ok(await aiSettings.set(b));
          case "remove": return ok(await aiSettings.remove());
          case "test": return withAi(async (ai) => {
            await ai.chat({ messages: [{ role: "user", content: "Reply with the word OK." }], maxTokens: 5, timeoutMs: 30_000 });
            return { ok: true };
          });
          default: return fail("invalid_action");
        }
      } catch (e) {
        if (e instanceof AiConfigError) return fail(e.message);
        throw e;
      }
    },
    "POST /api/assistant": (b) => withAi((ai) => ask(db, ai, b, log)),
    "POST /api/import-extract": (b) => withAi(async (ai) => {
      await db.internal("usage.take", { kind: "import" });
      return extractRows(ai, b);
    }),
    // Without a key the saved rules still run (job_uncategorized applies them) and nothing else happens.
    "POST /api/categorize": async () => {
      const cfg = await aiSettings?.get();
      if (cfg) await db.internal("usage.take", { kind: "categorize" });
      try {
        return ok(await categorizeNow(db, cfg ? makeAi(cfg) : null));
      } catch (e) {
        if (e instanceof AiError) { log(`ai: ${e.message}`); return fail(e.code, 502); }
        throw e;
      }
    },
    // Voice messages need a speech-to-text service; not in the local app yet (the button is hidden).
    "POST /api/transcribe": async () => fail("not_available"),

    // --- Banks and platforms with the user's own keys (server/connections/) ---
    "POST /api/connections": async (b) => {
      if (!connections) return fail("not_available");
      try {
        switch (b.action) {
          case "status": return ok(connections.status());
          case "save_platform": return ok(await connections.savePlatform(b.provider, (b.fields ?? {}) as Record<string, unknown>));
          case "remove_platform": return ok(await connections.removePlatform(b.provider));
          case "set_bank_app": return ok(await connections.setBankApp(b.app_id, b.private_key, typeof b.country === "string" ? b.country : "BG"));
          case "remove_bank_app": return ok(await connections.removeBankApp());
          case "remove_bank": return ok(await connections.removeBank(b.session_id));
          case "banks": return ok(await connections.banks(b.country));
          case "connect_bank": return ok(await connections.connectBank(b.bank, b.country, b.language));
          case "finish_bank": return ok(await connections.finishBank(b.url));
          case "cancel_bank": return ok(connections.cancelBank());
          case "sync": return ok(await connections.sync(b.provider, b.connection_id));
          default: return fail("invalid_action");
        }
      } catch (e) {
        if (e instanceof KeyError) return fail(e.message);
        const f = connectionFailure(e);
        if (f) { log(`connections: ${f[1]}`); return fail(f[1], f[0]); }
        throw e;
      }
    },
  };

  if (!lock) return routes;
  // While locked, every other route answers 423. A request counts as activity for the idle lock, but not one from an
  // AI app: it may ask all day while nobody is at the computer (Settings only asks for "info").
  return Object.fromEntries(Object.entries(routes).map(([key, handler]): [string, Handler] => [key,
    key === "POST /api/lock" ? handler : async (b) => {
      if (lock.isLocked()) return fail("app_locked", 423);
      if (key !== "POST /api/mcp" || b.action === "info") lock.touch();
      return handler(b);
    }]));
}

/** Runs a handler and turns SQL errors into the app's error codes. */
export async function runRoute(handler: Handler, body: Body, log: (msg: string) => void = console.error): Promise<Result> {
  try {
    return await handler(body);
  } catch (e) {
    const code = apiErrorCode(e);
    if (code) return [400, { error: code }];
    log(`api error: ${(e as Error)?.stack ?? e}`);
    return [500, { error: "internal_error" }];
  }
}
