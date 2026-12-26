/**
 * Starts KontoMate on this computer: database, backups, background jobs and the local web server.
 * Used by the desktop app (electron/main.ts) and by `npm run serve` (server/standalone.ts).
 *
 * Everything lives in one folder (appDir):
 *   data/        the database (PGlite), with the app version that wrote it (kontomate-version)
 *   backups/     daily backups and the copies made before an upgrade or a restore (backup.ts, restore.ts)
 *   logs/        kontomate.log (errors only; no file contents, but a database error can name the value it is about)
 *   token        the local API token (http.ts; the MCP bridge reads it too)
 *   server.json  the running app's port and process id, for the MCP bridge (removed on close)
 *   port         the desktop app's port, the same at every start (usualPort)
 *   version      the app version that last opened the data
 *   jobs.json    when each background job last ran (jobs.ts)
 *   language     the app's language, for messages when the database doesn't open (recovery.ts)
 *   ai.json, connections.json, lock.json, update.json   the user's keys, app lock and updates switch
 *
 * A start that fails throws a StartError, closes what it had opened and changes nothing the user has.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { openDb, type Db } from "./db";
import { createRoutes, type Health } from "./routes";
import { createLock } from "./lock";
import { createAiSettings, type KeyCodec } from "./ai/config";
import { createAi } from "./ai/client";
import { createKeyStore } from "./connections/keys";
import { createConnections, REDIRECT_URL } from "./connections/service";
import { startServer, type LocalServer } from "./http";
import { startJobs } from "./jobs";
import { dailyBackup, listCopies, preUpgradeCopy, stamp } from "./backup";
import { finishMove, hasData, isThere, pointerBroken, same, type DesktopHooks, type StartNote } from "./datadir";
import { moveTree, privateDir, readJson, removeParts, removeTree, writeFileSafe } from "./files";
import { holdFolder } from "./in-use";
import { readText, rememberLanguage, StartError, toStartError } from "./recovery";
import { applyPendingRestore, markUnreadable, requestRestore, VERSION_FILE } from "./restore";
import { DiskFiles } from "./storage";
import { analyze, tidy } from "./upkeep";
export type { DesktopHooks, StartNote };
import type { UpdateHooks } from "./update";
import baseSchema from "../db/base-schema.sql";
import kontomateSchema from "../db/kontomate-schema.sql";
import kontomateApi from "../db/kontomate-api.sql";

export const SCHEMA = [baseSchema, kontomateSchema, kontomateApi];

export interface AppOptions {
  appDir: string;
  /** The folder the app was started with, when the data was moved away from it (datadir.ts). */
  baseDir?: string;
  /** Start without data where there should be some (the user said so); otherwise that is a StartError. */
  allowEmpty?: boolean;
  /** A backup to put back before anything else: a file, or a name from the backups folder ("latest": the newest). */
  restoreFrom?: string;
  /** The built app (dist/). */
  staticDir: string;
  version: string;
  port?: number;
  devOrigin?: string;
  log?: (msg: string) => void;
  /** Opens a folder in the file manager (desktop app only). */
  reveal?: (path: string) => void;
  /** New notifications, and whether the app is locked just then. */
  onNotify?: (items: { id: number; title: string; body: string; link: string | null }[], locked: boolean) => void;
  /** Encrypts the user's keys at rest (the desktop app passes the OS key store); plain text without it. */
  keyCodec?: KeyCodec;
  /** How AI apps start the MCP bridge on this install (shown in Settings → Connect to AI apps). */
  mcp?: { command: string; args: string[]; env?: Record<string, string> };
  /** Desktop app only: restart (for Restore and Move) and the system's file pickers. */
  desktop?: DesktopHooks;
  /** Updates (desktop app): filled in by the caller once the updater is made; absent = Settings shows no updates. */
  update?: { current: UpdateHooks | null };
}

export interface RunningApp {
  db: Db;
  server: LocalServer;
  appDir: string;
  log: (msg: string) => void;
  /** after: a last step once the database is closed (moving the folder). */
  close(after?: () => void): Promise<void>;
}

/** Writes to the console and, once the app folder exists, to logs/kontomate.log. */
export function makeLogger(appDir: string) {
  const dir = path.join(appDir, "logs");
  const file = path.join(dir, "kontomate.log");
  try { if (fs.statSync(file).size > 2_000_000) fs.renameSync(file, `${file}.1`); } catch { /* none yet */ }
  return (msg: string) => {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    try {
      if (!fs.existsSync(appDir)) return;
      privateDir(dir);
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch { /* never fail on logging */ }
  };
}

/** The local API token, readable only by this user. New at every start: an old one, copied somewhere, opens nothing. */
export function localToken(appDir: string): string {
  const t = crypto.randomBytes(32).toString("base64url");
  writeFileSafe(path.join(appDir, "token"), t);
  return t;
}

/** Copies the data as it is before a new app version changes it: once per upgrade, however often that start fails. */
async function copyBeforeUpgrade(appDir: string, from: string, to: string, open: () => Promise<Db>, log: (m: string) => void): Promise<void> {
  const note = path.join(appDir, "upgrade.json");
  const made = readJson<{ from: string; copy: string; at: number }>(note);
  // The version file is written at every good start: a copy made after the last one still holds the same data.
  const lastGoodStart = fs.statSync(path.join(appDir, "version")).mtimeMs;
  if (made?.from === from && made.at > lastGoodStart && fs.existsSync(made.copy)) return;
  await (await open()).close(); // damaged files are reported now: a copy of them would only look like a good one
  const copy = preUpgradeCopy(path.join(appDir, "data"), path.join(appDir, "backups"), from);
  writeFileSafe(note, JSON.stringify({ from, copy, at: Date.now() }));
  log(`upgrade ${from} → ${to}: data copied to ${copy}`);
}

/**
 * Starts the server on the port it had last time: the page keeps its choices (Hide amounts, theme, hints) per address,
 * so a new port at every start would forget them. If another program has the port, a new one is taken and kept.
 */
export async function usualPort<S extends { port: number }>(file: string, start: (port: number) => Promise<S>): Promise<S> {
  const last = Number(readText(file));
  // Below the ports that systems give to outgoing connections (from 32768), where another program may sit by chance.
  const some = () => crypto.randomInt(20_000, 32_000);
  for (const port of [last >= 1024 && last <= 65_535 ? last : some(), some(), some()]) {
    try {
      const server = await start(port);
      if (port !== last) try { writeFileSafe(file, String(port)); } catch { /* another one next time */ }
      return server;
    } catch { /* in use, or kept back by the system */ }
  }
  return start(0);
}

export async function startApp(options: AppOptions): Promise<RunningApp> {
  const log = options.log ?? makeLogger(options.appDir);
  const undo: (() => unknown)[] = [];
  const note: StartNote & { file?: string } = {};
  try {
    const app = await start({ ...options, log }, note, undo);
    markUnreadable(options.appDir, false);
    return app;
  } catch (e) {
    for (const step of undo.reverse()) { try { await step(); } catch { /* the first error is the one that counts */ } }
    const error = toStartError(e, { folder: options.appDir, version: options.version, port: options.port, failedCopy: note.failed ? note.file : undefined });
    log(`start failed (${error.problem}): ${e instanceof Error ? e.stack : e}`);
    if (error.problem === "unreadable") { try { markUnreadable(options.appDir, true); } catch { /* then it counts as a normal restore */ } }
    throw error;
  }
}

async function start(
  { appDir, baseDir, allowEmpty, restoreFrom, staticDir, version, port, devOrigin, log, reveal, onNotify, keyCodec, mcp, desktop, update }: AppOptions & { log: (m: string) => void },
  note: StartNote & { file?: string }, undo: (() => unknown)[],
): Promise<RunningApp> {
  const base = baseDir ?? desktop?.baseDir ?? appDir;
  const moved = !same(base, appDir);
  // Nothing may be created where the data should be: that would hide a disk that is only not plugged in.
  if (!allowEmpty && pointerBroken(base)) throw new StartError("missing", { folder: "" });
  if (!allowEmpty && !isThere(base, appDir)) throw new StartError("missing", { folder: appDir });

  const dataDir = path.join(appDir, "data");
  const backups = path.join(appDir, "backups");
  const versionFile = path.join(appDir, "version");
  if (!fs.existsSync(appDir)) fs.mkdirSync(appDir, { recursive: true, mode: 0o700 });
  const hold = await holdFolder(appDir, { log });
  if ("by" in hold) throw new StartError("in_use", { folder: appDir, who: hold.by });
  undo.push(hold.release);
  for (const dir of [dataDir, backups]) if (fs.existsSync(dir)) privateDir(dir);
  removeParts(appDir);
  removeParts(backups);

  if (restoreFrom !== undefined) {
    const copies = listCopies(backups);
    const copy = restoreFrom === "latest" ? copies[0] : copies.find((c) => c.name === restoreFrom);
    requestRestore(appDir, copy?.file ?? restoreFrom, version);
  }
  // A restore asked for before the restart (Settings → Your data), or a move that failed while the app was closed.
  const files = (dir: string) => new DiskFiles(dir);
  const restore = await applyPendingRestore({
    appDir, version, log,
    open: async (dir, tarball) => {
      const probe = await openDb({ dataDir: dir, loadDataDir: tarball ?? undefined, files, mustHaveData: true, schema: SCHEMA });
      try {
        // Whoever made the backup may have let AI apps change data; here the user decides that again.
        await probe.finance("settings.set", { key: "mcp_writes", value: false });
      } finally {
        await probe.close();
      }
    },
  });
  Object.assign(note, { restored: restore.restored, failed: restore.failed, file: restore.file });
  const moveError = path.join(appDir, "move-error");
  if (fs.existsSync(moveError)) { note.failed = readText(moveError) || "move_copy_failed"; fs.rmSync(moveError, { force: true }); }

  // The first start makes the database, which takes a few seconds. Closed in the middle, it would never open again:
  // while this file is there and no version is, nothing of the user's can be in it, so the next start begins again.
  const making = path.join(appDir, "first-start");
  if (fs.existsSync(making) && !fs.existsSync(versionFile) && !removeTree(dataDir)) throw new Error(`could not remove ${dataDir}`);
  if (!hasData(appDir)) {
    const leftovers = fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0;
    const known = moved || leftovers || fs.existsSync(versionFile) || listCopies(backups).length > 0;
    if (known && !allowEmpty && !restore.empty && !fs.existsSync(making)) throw new StartError("missing", { folder: appDir });
    if (leftovers) { privateDir(backups); moveTree(dataDir, path.join(backups, `unreadable-${stamp()}`)); }
    writeFileSafe(making, "");
    fs.rmSync(versionFile, { force: true });
    privateDir(dataDir);
  }

  const lastVersion = readText(versionFile);
  if (lastVersion && lastVersion !== version) await copyBeforeUpgrade(appDir, lastVersion, version, () => openDb({ dataDir, files, schema: [] }), log);

  const db = await openDb({ dataDir, files, schema: SCHEMA, log });
  undo.push(() => db.close());
  writeFileSafe(versionFile, version);
  for (const done of ["first-start", "upgrade.json"]) fs.rmSync(path.join(appDir, done), { force: true });
  if (readText(path.join(dataDir, VERSION_FILE)) !== version) writeFileSafe(path.join(dataDir, VERSION_FILE), version);
  const saveLanguage = async () => rememberLanguage([appDir, base], (await db.one<{ l: unknown }>("SELECT value #>> '{}' AS l FROM user_settings WHERE key = 'language'"))?.l);
  await saveLanguage();
  // Imports come in a row, month after month: one look at the tables a moment after the last one is enough.
  let closed = false;
  let upkeep: ReturnType<typeof setTimeout> | undefined;
  const onCall = async (method: string, params: Record<string, unknown>) => {
    if (method === "settings.set" && params.key === "language") await saveLanguage();
    // Deleted rows stay in the files until the housekeeping has been there, and would get into the next backup.
    const step = method === "data.delete_all" ? () => tidy(db, { stopped: () => closed }) : method === "transactions.import" ? () => analyze(db, () => closed) : null;
    if (!step) return;
    clearTimeout(upkeep);
    upkeep = setTimeout(() => { step().catch((e) => log(`housekeeping: ${(e as Error).message}`)); }, method === "data.delete_all" ? 0 : 3_000);
  };

  const home = path.relative(fs.realpathSync.native(os.homedir()), fs.realpathSync.native(appDir));
  const health: Health = { outside_profile: process.platform === "win32" && (home.startsWith("..") || path.isAbsolute(home)) };
  const ai = createAiSettings(path.join(appDir, "ai.json"), keyCodec);
  const keys = createKeyStore(path.join(appDir, "connections.json"), keyCodec, REDIRECT_URL);
  for (const store of [ai, keys]) await store.protect().catch((e) => log(`keys not encrypted: ${(e as Error).message}`)); // tried again at the next start
  const connections = createConnections({ db, log, keys });
  undo.push(() => connections.stop());
  const lock = createLock(path.join(appDir, "lock.json"));
  const routes = createRoutes({ db, log, version, onCall, files: { appDir, backupDir: backups, reveal, desktop, note, health }, lock, ai, connections, mcp, update });
  const listen = (on: number) => startServer({ routes, staticDir, token: localToken(appDir), port: on, devOrigin, log });
  const server = port === undefined ? await usualPort(path.join(appDir, "port"), listen) : await listen(port);
  undo.push(() => server.close());
  const serverFile = path.join(appDir, "server.json");
  writeFileSafe(serverFile, JSON.stringify({ port: server.port, pid: process.pid }));
  undo.push(() => fs.rmSync(serverFile, { force: true }));
  const jobs = startJobs({ db, stateFile: path.join(appDir, "jobs.json"), onNotify: onNotify && ((items) => onNotify(items, lock.isLocked())), log, getAi: async () => { const c = await ai.get(); return c ? createAi(c) : null; },
    syncConnections: (only) => connections.sync(only ?? null, null, false) });

  if (desktop) finishMove(desktop.baseDir, log); // started from a moved folder: the old copy can go

  const backup = () => dailyBackup(db, backups, log).then(() => { delete health.backup_failed; }, (e) => {
    health.backup_failed = (e as NodeJS.ErrnoException).code === "ENOSPC" ? "disk_full" : "failed";
    log(`backup failed: ${(e as Error).message}`);
  });
  const firstBackup = setTimeout(backup, 10_000);
  const backupTimer = setInterval(backup, 60 * 60_000);

  let closing: Promise<void> | null = null;
  return {
    db, server, appDir, log,
    close: (after) => (closing ??= (async () => {
      closed = true;
      clearTimeout(upkeep);
      clearTimeout(firstBackup);
      clearInterval(backupTimer);
      await jobs.stop();
      connections.stop();
      await server.close();
      try { fs.rmSync(serverFile, { force: true }); } catch { /* already gone */ }
      await saveLanguage().catch(() => {});
      await db.close(); // flushes everything to disk
      log("closed");
      after?.();
    })().finally(hold.release)),
  };
}
