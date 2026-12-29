/**
 * Putting a backup back (Settings → Your data, or the dialog shown when the data doesn't open).
 *
 * A restore can't swap the database while it is open. requestRestore() checks the copy and notes it in restore.json,
 * the app restarts, and applyPendingRestore() does the work before anything opens the data:
 *   1. the copy is unpacked into data.restoring, beside the data, and opened there once, so a broken copy is found
 *      while nothing has changed yet;
 *   2. the data goes to backups/before-restore-… (the last 2 are kept; unreadable-… if it didn't open, never deleted)
 *      and the new folder takes its place.
 * The note goes last and says how far this got: closed or killed in step 1, the next start does step 1 again; in
 * step 2, it does the renames that are left.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { stamp } from "./backup";
import { copyTree, flushTree, freeBytes, moveTree, readJson, removeTree, treeSize, writeFileSafe } from "./files";

const NOTE = "restore.json";
const FRESH = "data.restoring";
/** Inside the data folder, so every backup says which version of KontoMate wrote it. */
export const VERSION_FILE = "kontomate-version";
const MAX_FILE = 500 * 1024 ** 2;
const MAX_DATA = 2 * 1024 ** 3;
/** A copy that ends the app each time it is opened is given up after this many starts. */
const TRIES = 3;
const KEEP_BEFORE_RESTORE = 2;

interface Note {
  /** A backup (.tar.gz) or a copy of the data folder; "" = put the data aside and start without any. */
  file: string;
  /** The current data didn't open. */
  unreadable?: boolean;
  tries?: number;
  /** Step 2 began: the folder in backups/ the current data goes to. */
  aside?: string;
}

export interface RestoreResult { restored?: string; failed?: string; /** The copy that failed. */ file?: string; /** Start without data. */ empty?: boolean }

const numbers = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())?.slice(1).map(Number);
/** True only for two proper version numbers: a development build ("dev") has none. */
export function isNewer(a: string, b: string): boolean {
  const x = numbers(a), y = numbers(b);
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** A PGlite data-dir dump is a gzipped tar with PG_VERSION in it. Returns the version that wrote it ("" = before 0.2). */
function inspectTar(tar: Buffer): string | null {
  const text = (from: number, length: number) => tar.toString("utf8", from, from + length).replace(/\0.*$/s, "");
  let found = false;
  let version = "";
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = text(off, 100);
    if (!name) break;
    const size = parseInt(text(off + 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size)) return null;
    if (/^\/?PG_VERSION$/.test(name)) found = true;
    if (name.replace(/^\//, "") === VERSION_FILE) version = text(off + 512, Math.min(size, 40)).trim();
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return found ? version : null;
}

const readText = (file: string) => { try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; } };

/**
 * Checks a backup file or a copy of the data folder before anything is replaced (PGlite itself quietly starts an
 * empty database from a file it can't read). Returns a file's bytes and the room the data needs.
 */
export function checkCopy(file: string, appVersion: string, maxData = MAX_DATA): { gz: Buffer | null; size: number } {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { throw new Error("restore_file_missing"); }
  let version: string | null;
  let gz: Buffer | null = null;
  let size: number;
  if (st.isDirectory()) {
    size = treeSize(file);
    version = fs.existsSync(path.join(file, "PG_VERSION")) ? readText(path.join(file, VERSION_FILE)) : null;
  } else {
    if (st.size > MAX_FILE) throw new Error("restore_too_big");
    gz = fs.readFileSync(file);
    let tar: Buffer;
    try {
      tar = zlib.gunzipSync(gz, { maxOutputLength: maxData });
    } catch (e) {
      throw new Error((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "restore_too_big" : "restore_invalid_file", { cause: e });
    }
    size = tar.length;
    version = inspectTar(tar);
  }
  if (version === null) throw new Error("restore_invalid_file");
  if (isNewer(version, appVersion)) throw new Error(`restore_newer_version:${version}`);
  return { gz, size };
}

function checkRoom(appDir: string, size: number): void {
  const free = freeBytes(appDir);
  if (free !== null && free < size + 50 * 1024 ** 2) throw new Error("restore_no_space");
}

// Left by a start whose database didn't open, so the restore after it knows what kind of data it puts aside.
const UNREADABLE = "unreadable";
export function markUnreadable(appDir: string, on: boolean): void {
  const file = path.join(appDir, UNREADABLE);
  if (on) writeFileSafe(file, "");
  else fs.rmSync(file, { force: true });
}

/** Notes a copy to put back at the next start. Throws a restore_* code when it can't be used. */
export function requestRestore(appDir: string, file: string, appVersion: string): void {
  checkRoom(appDir, checkCopy(file, appVersion).size);
  const unreadable = fs.existsSync(path.join(appDir, UNREADABLE));
  writeFileSafe(path.join(appDir, NOTE), JSON.stringify({ file: path.resolve(file), unreadable } satisfies Note));
}

/** The next start puts data that doesn't open aside and begins without any. */
export function requestEmptyStart(appDir: string): void {
  writeFileSafe(path.join(appDir, NOTE), JSON.stringify({ file: "", unreadable: true } satisfies Note));
}

/** Step 2. Can be repeated at every start: each line looks at what is already done. */
function swap(dataDir: string, aside: string, fresh: string | null): void {
  if (fresh && !fs.existsSync(fresh)) return;
  if (fs.existsSync(dataDir)) {
    // Both are there only when the old folder was copied to another disk: its removal is what is left.
    if (fs.existsSync(aside)) { if (!removeTree(dataDir)) throw new Error("restore_failed"); }
    else moveTree(dataDir, aside);
  }
  if (!fresh) return;
  try {
    moveTree(fresh, dataDir);
  } catch (e) {
    if (!fs.existsSync(dataDir) && fs.existsSync(aside)) moveTree(aside, dataDir);
    throw e;
  }
}

/** At the start, before the database opens: does what restore.json asks for, or goes on where it was cut off. */
export async function applyPendingRestore({ appDir, version, open, log }: {
  appDir: string;
  version: string;
  /** Opens the database in a folder (from a backup's bytes, or as it is there), brings it up to date and closes it. */
  open: (dataDir: string, tarball: Blob | null) => Promise<void>;
  log: (m: string) => void;
}): Promise<RestoreResult> {
  const dataDir = path.join(appDir, "data");
  const backups = path.join(appDir, "backups");
  const fresh = path.join(appDir, FRESH);
  const noteFile = path.join(appDir, NOTE);
  if (!fs.existsSync(noteFile)) {
    removeTree(fresh);
    return {};
  }
  const done = (r: RestoreResult): RestoreResult => { fs.rmSync(noteFile, { force: true }); removeTree(fresh); return r; };
  const note = readJson<Note>(noteFile);
  if (typeof note?.file !== "string") return done({ failed: "restore_file_missing" });
  const save = () => writeFileSafe(noteFile, JSON.stringify(note));
  const name = path.basename(note.file);
  try {
    if (!note.aside) {
      if (note.file) {
        note.tries = (note.tries ?? 0) + 1;
        if (note.tries > TRIES) throw new Error("restore_failed");
        save();
        const { gz, size } = checkCopy(note.file, version);
        checkRoom(appDir, size);
        if (!removeTree(fresh)) throw new Error("restore_failed");
        if (!gz) copyTree(note.file, fresh);
        await open(fresh, gz && new Blob([gz as Buffer<ArrayBuffer>]));
        flushTree(fresh);
      }
      fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
      note.aside = `${note.unreadable ? "unreadable" : "before-restore"}-${stamp()}`;
      save();
    }
    const aside = path.join(backups, path.basename(note.aside));
    swap(dataDir, aside, note.file ? fresh : null);
    if (note.file && !fs.existsSync(dataDir)) {
      if (fs.existsSync(aside)) moveTree(aside, dataDir);
      throw new Error("restore_failed");
    }
    log(`${note.file ? `restored ${note.file}` : "starting without data"}; the previous data is in ${fs.existsSync(aside) ? aside : "(none)"}`);
    const old = fs.readdirSync(backups).filter((n) => n.startsWith("before-restore-")).sort().reverse().slice(KEEP_BEFORE_RESTORE);
    for (const n of old) removeTree(path.join(backups, n));
    return done(note.file ? { restored: name } : { empty: true });
  } catch (e) {
    const code = e instanceof Error ? e.message : String(e);
    log(`restore of ${note.file || "(no data)"} failed: ${code}`);
    // The renames stopped halfway and couldn't be taken back: the note stays, and the next start goes on from here.
    if (note.aside && !fs.existsSync(dataDir)) throw e;
    return done({ failed: /^restore_(newer_version|too_big|no_space|file_missing)/.test(code) ? code : "restore_failed", file: name });
  }
}
