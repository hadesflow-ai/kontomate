/**
 * Optional app lock: a password for this computer's KontoMate, off by default. When it is on, the app starts
 * locked and locks again after the idle minutes the user chose (the window asks for the lock; the server also
 * locks by itself when no request came for that long). While locked every /api/* route except /api/lock answers
 * 423 app_locked, so the lock is enforced here, not only on screen.
 *
 * It keeps someone at this computer out of the app. It does not encrypt the data folder: that is what the
 * operating system's disk encryption (BitLocker, FileVault, LUKS) is for, and the app says so.
 *
 * Stored in <appDir>/lock.json: the scrypt hash with its salt and settings, the idle minutes, and the wrong tries so
 * far, so that closing the app doesn't start the counting again.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { writeFileSafe } from "./files";

/** One of OWASP's settings for scrypt. A lock from 0.1.2 has lighter ones and doesn't name them. */
const SCRYPT = { N: 1 << 15, r: 8, p: 3 };
const SCRYPT_0_1 = { N: 1 << 15, r: 8, p: 1 };
const MIN_LENGTH = 8;
const MAX_LENGTH = 200;
/** After this many wrong passwords in a row, each further try waits WAIT_MS. */
const FREE_TRIES = 5;
const WAIT_MS = 30_000;
const IDLE_CHOICES = [0, 1, 5, 10, 15, 30, 60];

interface Stored { salt: string; hash: string; scrypt: typeof SCRYPT; idle_minutes: number; tries: number; wait_until: number }

export interface LockStatus { enabled: boolean; locked: boolean; idle_minutes: number; wait_seconds: number }

export class LockError extends Error {}

function hash(password: string, { salt, scrypt }: Pick<Stored, "salt" | "scrypt">): Promise<string> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, Buffer.from(salt, "base64"), 32, { ...scrypt, maxmem: 256 * scrypt.N * scrypt.r }, (e, key) => (e ? reject(e) : resolve(key.toString("base64")))));
}
const newHash = async (password: string) => {
  const how = { salt: crypto.randomBytes(16).toString("base64"), scrypt: SCRYPT };
  return { ...how, hash: await hash(password, how) };
};

export interface AppLock {
  status(): LockStatus;
  isLocked(): boolean;
  /** A request from the app's window: counts as activity for the idle timer. */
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
    if (typeof v.salt === "string" && typeof v.hash === "string") stored = { ...v, scrypt: v.scrypt ?? SCRYPT_0_1, idle_minutes: Number(v.idle_minutes) || 0,
      tries: Number(v.tries) || 0, wait_until: Math.min(Number(v.wait_until) || 0, now() + WAIT_MS) }; // the clock may have been set back
  } catch { /* no lock set */ }
  let locked = !!stored;
  let lastSeen = now();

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
    if (typeof v !== "string" || v.length < MIN_LENGTH) throw new LockError(`password_min_length:${MIN_LENGTH}`);
    if (v.length > MAX_LENGTH) throw new LockError("password_too_long");
    return v;
  };
  /** A full disk is no reason to keep the user out; the count then lasts as long as the app runs. */
  const count = (tries: number) => {
    if (!stored) return;
    stored.tries = tries;
    stored.wait_until = tries >= FREE_TRIES ? now() + WAIT_MS : 0;
    try { save(); } catch { /* see above */ }
  };
  const verify = async (password: unknown) => {
    if (!stored) return;
    if (now() < stored.wait_until) throw new LockError("lock_wait");
    count(stored.tries + 1); // before the check: many tries at once, or ending the app during one, are no free tries
    const ok = typeof password === "string" && password.length <= MAX_LENGTH
      && crypto.timingSafeEqual(Buffer.from(await hash(password, stored), "base64"), Buffer.from(stored.hash, "base64"));
    if (!ok) throw new LockError("wrong_password");
    count(0);
  };
  /** The password is only known when it is entered: then an older hash is replaced. */
  const strengthen = async (password: string) => {
    const was = stored;
    if (!was || JSON.stringify(was.scrypt) === JSON.stringify(SCRYPT)) return;
    const next = await newHash(password);
    if (stored !== was) return;
    stored = { ...was, ...next };
    try { save(); } catch { stored = was; }
  };

  return {
    status() {
      if (idleExpired()) locked = true;
      return {
        enabled: !!stored,
        locked: !!stored && locked,
        idle_minutes: stored?.idle_minutes ?? 0,
        wait_seconds: Math.max(0, Math.ceil(((stored?.wait_until ?? 0) - now()) / 1000)),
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
      await strengthen(String(password));
    },
    async set(password, current, idleMinutes) {
      const pw = passwordValue(password);
      const idle = idleValue(idleMinutes);
      await verify(current);
      stored = { ...(await newHash(pw)), idle_minutes: idle, tries: 0, wait_until: 0 };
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
