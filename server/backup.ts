/**
 * Backups of the local database, so a crash, a bad upgrade or a broken disk sector never costs the user their data.
 *
 * - A daily backup (PGlite's own data-dir dump, gzipped tar) in <appDir>/backups: the newest 7, plus one a week
 *   for the 4 weeks before.
 * - Before a new app version first opens the data (schema upgrade), the closed data folder is copied as is.
 * - "Back up now" and "Restore" (Settings → Your data) use the same files; restore.ts puts one back.
 */
import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db";
import { copyTree, PART, removeParts, removeTree, rename, writeFileSafe } from "./files";

const DAILY_KEEP = 7;
const WEEKLY_KEEP = 4;
/** kontomate-<day>[-<time>][-before-delete].tar.gz */
const FILE = /^kontomate-(\d{4}-\d{2}-\d{2})(?:-\d{6})?(-before-delete)?\.tar\.gz$/;
/** Backups made by "Delete all data" are kept apart from the daily rotation: the newest few. */
const BEFORE_DELETE_KEEP = 3;

const two = (n: number) => String(n).padStart(2, "0");
/** For folder names, in UTC: 20261225-124923. */
export const stamp = (d = new Date()) => d.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
const day = (d = new Date()) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const clock = (d = new Date()) => `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

export interface BackupInfo { file: string; name: string; size: number; created: string }

export function listBackups(dir: string): BackupInfo[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((n) => FILE.test(n))
    .map((name) => {
      const file = path.join(dir, name);
      const st = fs.statSync(file);
      return { file, name, size: st.size, created: madeAt(name, st.mtime).toISOString() };
    })
    .sort((a, b) => b.created.localeCompare(a.created));
}

/** The file's own time, unless copying it changed that: then the day in its name. */
function madeAt(name: string, mtime: Date): Date {
  const d = FILE.exec(name)![1];
  return day(mtime) === d ? mtime : new Date(`${d}T12:00:00`);
}

/** Every copy of the data that can be put back, the newest first: backups, and the folders set aside before a change. */
export interface Copy { file: string; name: string; kind: "daily" | "delete" | "update" | "restore"; version?: string; created: Date }

export function listCopies(dir: string): Copy[] {
  const files: Copy[] = listBackups(dir).map((b) => ({ file: b.file, name: b.name, kind: FILE.exec(b.name)![2] ? "delete" : "daily", created: new Date(b.created) }));
  const folders = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).flatMap((name): Copy[] => {
    const m = /^(?:pre-upgrade-(.+)|before-restore)-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(name);
    const file = path.join(dir, name);
    if (!m || !fs.existsSync(path.join(file, "PG_VERSION"))) return [];
    const [y, mo, d, h, mi, s] = m.slice(2).map(Number);
    return [{ file, name, kind: m[1] ? "update" : "restore", version: m[1], created: new Date(Date.UTC(y, mo - 1, d, h, mi, s)) }];
  });
  return [...files, ...folders].sort((a, b) => b.created.getTime() - a.created.getTime());
}

/** Everything in the backups folder that holds the user's data: backups, copies from before an update or a restore. */
export function allCopies(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => FILE.test(n) || /^(pre-upgrade|before-restore|unreadable)-/.test(n)).map((n) => path.join(dir, n));
  } catch { return []; }
}

/** Writes a backup now; returns its path. label: "" or "-before-delete". */
export async function backupNow(db: Db, dir: string, label: "" | "-before-delete" = ""): Promise<string> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const blob = await db.pg.dumpDataDir("gzip");
  const data = Buffer.from(await blob.arrayBuffer());
  const name = (d: Date) => path.join(dir, `kontomate-${day(d)}-${clock(d)}${label}.tar.gz`);
  const at = new Date();
  while (fs.existsSync(name(at))) at.setSeconds(at.getSeconds() + 1); // two in one second: the first one stays
  const file = name(at);
  writeFileSafe(file, data); // never a half-written backup under the real name
  return file;
}

/** The daily backup, if today has none yet (a before-delete backup doesn't count); then drops old ones. */
export async function dailyBackup(db: Db, dir: string, log: (m: string) => void = console.log): Promise<void> {
  const today = day();
  if (listBackups(dir).some((b) => b.name.startsWith(`kontomate-${today}`) && !FILE.exec(b.name)![2])) return;
  // First what is no longer needed: on a full disk that can be the room for the new one.
  removeParts(dir);
  prune(dir, today);
  const file = await backupNow(db, dir);
  log(`backup written: ${file}`);
  prune(dir);
}

/** upcoming: the day about to get its backup, counted as if it had one. */
function prune(dir: string, upcoming?: string) {
  const every = listBackups(dir); // newest first
  const beforeDelete = every.filter((b) => FILE.exec(b.name)![2]);
  const all = every.filter((b) => !FILE.exec(b.name)![2]);
  const keep = new Set<string>();
  // The newest backup of each of the newest 7 days…
  const days = new Set<string>(upcoming ? [upcoming] : []);
  for (const b of all) {
    const d = FILE.exec(b.name)![1];
    if (days.has(d) || days.size >= DAILY_KEEP) continue;
    days.add(d);
    keep.add(b.name);
  }
  // …then the newest of each of the 4 weeks before.
  const weeks = new Set<number>();
  for (const b of all) {
    const d = FILE.exec(b.name)![1];
    if (days.has(d)) continue;
    const week = Math.floor(Date.parse(d) / (7 * 864e5));
    if (weeks.has(week) || weeks.size >= WEEKLY_KEEP) continue;
    weeks.add(week);
    keep.add(b.name);
  }
  for (const b of all) if (!keep.has(b.name)) fs.rmSync(b.file, { force: true });
  for (const b of beforeDelete.slice(BEFORE_DELETE_KEEP)) fs.rmSync(b.file, { force: true });
}

/** Copies the (closed) data folder before a new app version opens it. Keeps the last 3 such copies. */
export function preUpgradeCopy(dataDir: string, dir: string, fromVersion: string): string {
  const target = path.join(dir, `pre-upgrade-${fromVersion}-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyTree(dataDir, `${target}${PART}`, false);
  rename(`${target}${PART}`, target);
  for (const c of listCopies(dir).filter((x) => x.kind === "update").slice(3)) removeTree(c.file);
  return target;
}
