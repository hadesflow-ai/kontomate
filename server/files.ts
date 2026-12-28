/**
 * Files that have to survive a crash, a full disk and a power cut: keys, settings, notes about a restore or a move,
 * backups. A file is written beside its final place, flushed to the disk, and only then renamed over the old one, so
 * whatever goes wrong in between, the old content is still there.
 *
 * Folders are copied file by file: fs.cpSync ends the whole process on Windows with Node 22 when a path has Cyrillic
 * or accented letters.
 */
import fs from "node:fs";
import path from "node:path";

/** The unfinished file beside the real one; a leftover is removed at the next start (removeParts). */
export const PART = ".part";

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";

/** Waits without giving up the thread: these steps run before the app is up or while it closes. */
function pause(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* no Atomics.wait on this thread */ }
  }
}

/** Windows: a virus scanner or another reader can hold a file or folder for a moment; then a step is tried again. */
export function patient<T>(step: () => T, patienceMs = 2_000): T {
  const until = Date.now() + patienceMs;
  for (;;) {
    try {
      return step();
    } catch (e) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(codeOf(e)) || Date.now() >= until) throw e;
      pause(50);
    }
  }
}

export const rename = (from: string, to: string, patienceMs?: number) => patient(() => fs.renameSync(from, to), patienceMs);

/** Waits until the disk has the file. Some network and USB file systems can't: that is no reason to fail. */
export function flush(fd: number): void {
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    if (!["EPERM", "EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(codeOf(e))) throw e;
  }
}

/** The names in a folder (a new or renamed file), which only macOS and Linux keep apart from the file itself. */
function flushFolder(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(dir, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* not on this file system */ }
}

/** Replaces a file in one step: after a failure (a full disk, say) the old content is still there. */
export function writeFileSafe(file: string, data: string | Uint8Array, mode = 0o600): void {
  const part = `${file}${PART}`;
  try {
    fs.rmSync(part, { force: true });
    const fd = fs.openSync(part, "w", mode);
    try {
      fs.writeFileSync(fd, data);
      flush(fd);
    } finally {
      fs.closeSync(fd);
    }
    rename(part, file);
  } catch (e) {
    try { fs.rmSync(part, { force: true }); } catch { /* the next start removes it */ }
    throw e;
  }
  flushFolder(path.dirname(file));
}

export function readJson<T>(file: string): T | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as T;
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** Unfinished files a crash or a full disk left behind. */
export function removeParts(dir: string): void {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) if (n.endsWith(PART)) removeTree(path.join(dir, n));
}

/**
 * Copies a file or a folder with everything in it, times included, and waits until the disk has it: with the thousand
 * files of a database that takes seconds. safe = false: the original stays, so a power cut may cost the copy.
 */
export function copyTree(from: string, to: string, safe = true): void {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const n of fs.readdirSync(from)) copyTree(path.join(from, n), path.join(to, n), safe);
    if (safe) flushFolder(to);
  } else if (st.isFile()) {
    fs.copyFileSync(from, to);
    if (safe) {
      const fd = fs.openSync(to, "r+");
      try { flush(fd); } finally { fs.closeSync(fd); }
    }
    fs.utimesSync(to, st.atime, st.mtime);
  }
}

/** Moves a folder in one step; to another disk (a backups folder linked elsewhere) it is copied first. */
export function moveTree(from: string, to: string): void {
  try {
    rename(from, to, 10_000);
  } catch (e) {
    if (codeOf(e) !== "EXDEV") throw e;
    const part = `${to}${PART}`;
    removeTree(part);
    copyTree(from, part);
    rename(part, to);
    if (!removeTree(from)) throw e;
  }
}

/** Waits until the disk has every file of a folder that something else wrote. */
export function flushTree(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) flushTree(full);
    else if (e.isFile()) {
      const fd = fs.openSync(full, "r+");
      try { flush(fd); } finally { fs.closeSync(fd); }
    }
  }
  flushFolder(dir);
}

/** Deletes a file or folder. False when something is still in use (Windows): try again at the next start. */
export function removeTree(target: string): boolean {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

export function treeSize(target: string): number {
  let st: fs.Stats;
  try { st = fs.statSync(target); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(target).reduce((sum, n) => sum + treeSize(path.join(target, n)), 0);
}

/** Free space where a folder is, or null when the system doesn't say. */
export function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/** A folder only this user can look into (macOS and Linux; on Windows it has the rights of the folder it is in). */
export function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try { fs.chmodSync(dir, 0o700); } catch { /* someone else's folder, or a file system without rights */ }
}
