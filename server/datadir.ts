/**
 * Where KontoMate keeps its files, and moving them (Settings → Your data → Move).
 *
 * The desktop app starts from a base folder (Electron's userData, which also holds Chromium's own cache). When the
 * user moved the data, that base folder holds only `location.json` = { dir, from? } pointing at the new folder; the app
 * and the MCP bridge both follow it (resolveAppDir), so AI-app setups made before the move keep working.
 *
 * A move copies KontoMate's own files (never Chromium's) while the database is closed, checks every file arrived with
 * its size, then writes the pointer. The old copies are deleted only after the app started from the new folder
 * (finishMove), so a failed copy or a crash never loses data.
 */
import fs from "node:fs";
import path from "node:path";
import { copyTree, readJson, removeTree, writeFileSafe } from "./files";

/** KontoMate's own files and folders in an app folder. */
export const APP_FILES = [
  "data", "backups", "logs", "token", "version", "jobs.json", "ai.json", "connections.json", "lock.json", "restore.json",
  "update.json", "language", "port",
];
const POINTER = "location.json";
/** In the new folder while a move copies into it: a folder with this holds nothing but an unfinished move. */
const MOVING = "moving";

interface Pointer { dir: string; from?: string }

function readPointer(base: string): Pointer | null {
  const p = readJson<Pointer>(path.join(base, POINTER));
  return typeof p?.dir === "string" && p.dir ? p : null;
}

/** The pointer is there but can't be read: the data is somewhere, only not known where. */
export const pointerBroken = (base: string) => fs.existsSync(path.join(base, POINTER)) && !readPointer(base);

export const hasData = (appDir: string) => fs.existsSync(path.join(appDir, "data", "PG_VERSION"));

/** False when the data was moved to a folder that isn't there now (a disk that isn't connected). */
export const isThere = (base: string, appDir: string) => same(base, appDir) || fs.existsSync(appDir);

/** For a folder the user picked: the app folder with the data (itself, a KontoMate folder in it, or the one around "data"). */
export function findData(dir: string): string | null {
  return [dir, path.join(dir, "KontoMate"), ...(path.basename(dir) === "data" ? [path.dirname(dir)] : [])].find(hasData) ?? null;
}

/** Where the data is from now on; the base folder itself needs no pointer. */
export function pointTo(base: string, dir: string): void {
  if (same(base, dir)) fs.rmSync(path.join(base, POINTER), { force: true });
  else writeFileSafe(path.join(base, POINTER), JSON.stringify({ dir: path.resolve(dir) }));
}

/** The folder that holds the data: the base folder, or where location.json points. */
export function resolveAppDir(base: string): string {
  const p = readPointer(base);
  return p ? path.resolve(p.dir) : base;
}

export const same = (a: string, b: string) => {
  const n = (x: string) => path.resolve(x).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

/** Folder names that cloud-sync clients use (Windows, macOS, Linux). */
const CLOUD_NAMES: [RegExp, string][] = [
  [/^onedrive\b/i, "OneDrive"],
  [/^dropbox\b/i, "Dropbox"],
  [/^(google ?drive|my drive|googledrive-.*)$/i, "Google Drive"],
  [/^(icloud ?drive.*|mobile documents|com~apple~clouddocs)$/i, "iCloud"],
  [/^box( sync)?$/i, "Box"],
  [/^pcloud ?drive$/i, "pCloud"],
  [/^mega(sync)?( downloads)?$/i, "MEGA"],
  [/^nextcloud$/i, "Nextcloud"],
  [/^owncloud$/i, "ownCloud"],
];

/**
 * The cloud service whose synced folder holds `target`, or null. A synced data folder sends the whole database and
 * its backups to that cloud, and a sync client changing files under a running database can break it, so a move
 * there needs a second "yes" (routes.ts). Recognised by the OneDrive variables Windows sets, macOS's CloudStorage
 * folder, and the usual folder names.
 */
export function cloudFolder(target: string, env: Record<string, string | undefined> = process.env): string | null {
  const full = path.resolve(target);
  for (const v of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const root = env[v];
    if (!root) continue;
    const rel = path.relative(path.resolve(root), full);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) return "OneDrive";
  }
  const parts = full.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    // macOS: ~/Library/CloudStorage/<Provider-account>/…
    if (parts[i] === "CloudStorage" && parts[i - 1] === "Library" && parts[i + 1]) {
      const p = parts[i + 1];
      return CLOUD_NAMES.find(([re]) => re.test(p.split("-")[0]))?.[1] ?? p.split("-")[0];
    }
    const hit = CLOUD_NAMES.find(([re]) => re.test(parts[i]));
    if (hit) return hit[1];
  }
  return null;
}

/**
 * Checks a target for a move: not the current folder, not inside it, and empty (or missing).
 * Throws an error code for the UI (`move_same`, `move_inside`, `move_not_empty`).
 */
export function checkMoveTarget(current: string, target: string, base?: string): void {
  if (same(current, target)) throw new Error("move_same");
  const rel = path.relative(path.resolve(current), path.resolve(target));
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error("move_inside");
  if (!fs.existsSync(target)) return;
  // The default place also holds the system's own files for the app: there only KontoMate's files must be absent.
  const names = fs.readdirSync(target).filter((n) => n !== POINTER);
  if (names.includes(MOVING)) return;
  const busy = base && same(target, base) ? names.some((n) => APP_FILES.includes(n) && n !== "language") : names.length > 0;
  if (busy) throw new Error("move_not_empty");
}

function sizes(dir: string, rel = ""): Map<string, number> {
  const out = new Map<string, number>();
  const full = path.join(dir, rel);
  if (!fs.existsSync(full)) return out;
  const st = fs.statSync(full);
  if (st.isFile()) out.set(rel, st.size);
  else for (const n of fs.readdirSync(full)) for (const [k, v] of sizes(dir, path.join(rel, n))) out.set(k, v);
  return out;
}

/**
 * Copies the app files from `current` to `target` (database closed!) and points `base` at the target.
 * Moving back to the base folder itself removes the pointer instead.
 */
export function moveAppDir(base: string, current: string, target: string): void {
  checkMoveTarget(current, target, base);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const clear = () => { for (const name of APP_FILES) removeTree(path.join(target, name)); };
  try {
    if (fs.existsSync(path.join(target, MOVING))) clear();
    fs.writeFileSync(path.join(target, MOVING), "");
    for (const name of APP_FILES) {
      const from = path.join(current, name);
      if (fs.existsSync(from)) copyTree(from, path.join(target, name));
    }
    for (const name of APP_FILES) {
      const a = sizes(current, name), b = sizes(target, name);
      for (const [k, v] of a) if (b.get(k) !== v) throw new Error("move_copy_failed");
    }
    // Back to the default place too: { dir: base } until the next start cleans up the old folder.
    writeFileSafe(path.join(base, POINTER), JSON.stringify({ dir: path.resolve(target), from: current }));
  } catch (e) {
    clear();
    throw e instanceof Error && e.message.startsWith("move_") ? e : new Error("move_copy_failed");
  } finally {
    removeTree(path.join(target, MOVING));
  }
}

/** After a start from the new folder: deletes the old copies and forgets where they were. */
export function finishMove(base: string, log: (m: string) => void = () => {}): void {
  const p = readPointer(base);
  if (!p?.from) return;
  const dir = path.resolve(p.dir);
  removeTree(path.join(dir, MOVING));
  if (!same(p.from, dir)) {
    for (const name of APP_FILES) removeTree(path.join(p.from, name));
    log(`data moved from ${p.from} to ${dir}; old copy removed`);
  }
  pointTo(base, dir);
}

/** Version 0.1 left the switch for updates behind when it moved the data: take it along. */
export function bringUpdateSwitch(base: string, appDir: string): void {
  const old = path.join(base, "update.json"), now = path.join(appDir, "update.json");
  if (same(base, appDir) || !fs.existsSync(old) || !fs.existsSync(appDir)) return;
  if (!fs.existsSync(now)) copyTree(old, now);
  removeTree(old);
}

export interface DesktopHooks {
  /** The folder the app was started with; a moved data folder is pointed at from there (server/datadir.ts). */
  baseDir: string;
  /** Closes the app, runs `after` (the database is closed then), and starts it again. */
  restart(after?: () => void): void;
  pickFile(): Promise<string | null>;
  pickFolder(): Promise<string | null>;
}

/** What happened at this start, for Settings: a restore, or a move that couldn't be done. */
export interface StartNote { restored?: string; failed?: string }
