/**
 * Optional app lock: a password for this computer's KontoMate, off by default. When it is on, the app starts
 * locked and locks again after the idle minutes the user chose (the window asks for the lock; the server also
 * locks by itself when no request came for that long). While locked every /api/* route except /api/lock answers
 * 423 app_locked, so the lock is enforced here, not only on screen.
 *
 * It keeps someone at this computer out of the app. It does not encrypt the data folder: that is what the
 * operating system's disk encryption (BitLocker, FileVault, LUKS) is for, and the app says so.
 *
 * Stored in <appDir>/lock.json: { salt, hash, idle_minutes } with scrypt (N=2^15). Nothing else.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { writeFileSafe } from "./files";

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_LENGTH = 4;
const MAX_LENGTH = 200;
/** After this many wrong passwords in a row, each further try waits WAIT_MS. */
const FREE_TRIES = 5;
const WAIT_MS = 30_000;
const IDLE_CHOICES = [0, 1, 5, 10, 15, 30, 60];

interface Stored { salt: string; hash: string; idle_minutes: number }

export interface LockStatus { enabled: boolean; locked: boolean; idle_minutes: number; wait_seconds: number }

export class LockError extends Error {}

function hash(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, Buffer.from(salt, "base64"), 32, SCRYPT, (e, key) => (e ? reject(e) : resolve(key.toString("base64")))));
}

export interface AppLock {
  status(): LockStatus;
  isLocked(): boolean;
  /** Any allowed request: counts as activity for the idle timer. */
  touch(): void;
  lock(): void;
  unlock(password: unknown): Promise<void>;
  set(password: unknown, current: unknown, idleMinutes: unknown): Promise<void>;
  setIdle(idleMinutes: unknown): void;
  remove(current: unknown): Promise<void>;
}

export function createLock(file: string, now: () => number = Date.now): AppLock {
  let stored: Stored | null = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Stored;
    if (typeof v.salt === "string" && typeof v.hash === "string") stored = { ...v, idle_minutes: Number(v.idle_minutes) || 0 };
  } catch { /* no lock set */ }
  let locked = !!stored;
  let lastSeen = now();
  let wrong = 0;
  let waitUntil = 0;

  const save = () => {
    if (stored) writeFileSafe(file, JSON.stringify(stored));
    else fs.rmSync(file, { force: true });
  };
  const idleExpired = () => !!stored && stored.idle_minutes > 0 && now() - lastSeen > stored.idle_minutes * 60_000;
  const idleValue = (v: unknown): number => {
    const n = Number(v ?? 0);
    if (!IDLE_CHOICES.includes(n)) throw new LockError("invalid_idle");
    return n;
  };
  const passwordValue = (v: unknown): string => {
    if (typeof v !== "string" || v.length < MIN_LENGTH) throw new LockError("password_too_short");
    if (v.length > MAX_LENGTH) throw new LockError("password_too_long");
    return v;
  };
  const verify = async (password: unknown) => {
    if (!stored) return;
    if (now() < waitUntil) throw new LockError("lock_wait");
    const ok = typeof password === "string" && password.length <= MAX_LENGTH
      && crypto.timingSafeEqual(Buffer.from(await hash(password, stored.salt), "base64"), Buffer.from(stored.hash, "base64"));
    if (!ok) {
      wrong += 1;
      if (wrong >= FREE_TRIES) waitUntil = now() + WAIT_MS;
      throw new LockError("wrong_password");
    }
    wrong = 0;
    waitUntil = 0;
  };

  return {
    status() {
      if (idleExpired()) locked = true;
      return {
        enabled: !!stored,
        locked: !!stored && locked,
        idle_minutes: stored?.idle_minutes ?? 0,
        wait_seconds: Math.max(0, Math.ceil((waitUntil - now()) / 1000)),
      };
    },
    isLocked() {
      if (idleExpired()) locked = true;
      return !!stored && locked;
    },
    touch() { lastSeen = now(); },
    lock() { if (stored) locked = true; },
    async unlock(password) {
      await verify(password);
      locked = false;
      lastSeen = now();
    },
    async set(password, current, idleMinutes) {
      const pw = passwordValue(password);
      const idle = idleValue(idleMinutes);
      await verify(current);
      const salt = crypto.randomBytes(16).toString("base64");
      stored = { salt, hash: await hash(pw, salt), idle_minutes: idle };
      save();
      locked = false;
      lastSeen = now();
    },
    setIdle(idleMinutes) {
      if (!stored) throw new LockError("lock_not_set");
      stored.idle_minutes = idleValue(idleMinutes);
      save();
    },
    async remove(current) {
      await verify(current);
      stored = null;
      locked = false;
      save();
    },
  };
}
