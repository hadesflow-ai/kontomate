/**
 * One process per data folder: a second one would overwrite what the first has saved, without either noticing.
 * Whoever opens the folder (the desktop app, npm run serve or dev, an app started by the MCP bridge) holds
 * running.lock in it and touches it every ten seconds. That tells a lock left by a crash from one in use:
 *
 *   its process is gone, or the computer was started since     → left behind
 *   touched in the last two minutes, or the app's port answers → in use (timers rest while a computer sleeps)
 *   anything else, like a lock from another computer           → in use if it is touched while we watch
 *
 * A process that finds somebody else in its lock ends at once, without writing anything.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PART, patient, readJson, rename } from "./files";

const BEAT_MS = 10_000;
const RECENT_MS = 2 * 60_000;
/** Nobody is silent this long while starting or closing; afterwards the port answers. */
const SILENT_MS = 10 * 60_000;

interface Holder { id: string; pid: number; host: string; platform: string }

const lockFile = (appDir: string) => path.join(appDir, "running.lock");
const read = (file: string) => { const h = readJson<Holder>(file); return h?.id ? h : null; };
const touched = (file: string) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
const silence = (at: number) => Math.abs(Date.now() - at); // a clock that was set back counts too
const here = (h: Holder) => h.host === os.hostname() && h.platform === process.platform;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gone(h: Holder, at: number): boolean {
  if (!here(h)) return false;
  if (at < Date.now() - os.uptime() * 1000 - BEAT_MS) return true;
  try { process.kill(h.pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

function answers(appDir: string, pid: number): Promise<boolean> {
  const server = readJson<{ port: number; pid: number }>(path.join(appDir, "server.json"));
  if (server?.pid !== pid) return Promise.resolve(false);
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port: server.port, timeout: 2_000 });
    const end = (ok: boolean) => () => { s.destroy(); resolve(ok); };
    s.on("connect", end(true)).on("timeout", end(false)).on("error", end(false));
  });
}

async function held(appDir: string, h: Holder, beatMs: number): Promise<boolean> {
  const at = touched(lockFile(appDir));
  if (gone(h, at)) return false;
  if (silence(at) < RECENT_MS) return true;
  if (here(h)) {
    if (await answers(appDir, h.pid)) return true;
    if (silence(at) > SILENT_MS) return false; // another program has the number now
  }
  for (let i = 0; i < 15; i++) {
    await wait(beatMs / 10);
    if (touched(lockFile(appDir)) !== at) return true;
  }
  return false;
}

/** Whether a KontoMate on this computer is starting or running with this folder. */
export function inUse(appDir: string): boolean {
  const h = read(lockFile(appDir)), at = touched(lockFile(appDir));
  return !!h && !gone(h, at) && silence(at) < RECENT_MS;
}

export interface HoldOptions {
  log(m: string): void;
  /** Somebody else has the folder now; what this process has in memory may not be written any more. */
  onLost?: () => void;
  beatMs?: number;
}

/** Takes the folder for this process: how to give it back, or who has it. */
export async function holdFolder(appDir: string, { log, onLost = () => process.exit(1), beatMs = BEAT_MS }: HoldOptions): Promise<{ release(): void } | { by: string }> {
  const file = lockFile(appDir);
  const me: Holder = { id: crypto.randomUUID(), pid: process.pid, host: os.hostname(), platform: process.platform };
  const content = JSON.stringify(me);
  const create = () => patient(() => {
    try { fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 }); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  });

  while (!create()) {
    let other = read(file);
    if (!other && fs.existsSync(file)) { await wait(1_000); other = read(file); } // being written, or cut off
    if (other && await held(appDir, other, beatMs)) return { by: `pid ${other.pid}, ${other.host}` };
    if (!fs.existsSync(file) || read(file)?.id !== other?.id) continue; // given back, or somebody was faster
    const mine = `${file}.${me.id}${PART}`;
    fs.writeFileSync(mine, content, { mode: 0o600 });
    rename(mine, file);
    await wait(250); // two at the same moment: the last one has it
    if (read(file)?.id !== me.id) continue;
    log(`took over ${file}, left by ${other ? `pid ${other.pid}, ${other.host}` : "an unfinished start"}`);
    break;
  }

  const timer = setInterval(() => {
    const now = read(file);
    if (now && now.id !== me.id) {
      clearInterval(timer);
      log(`another KontoMate has taken ${appDir} (pid ${now.pid}, ${now.host}): this one stops`);
      return onLost();
    }
    try { if (now) fs.utimesSync(file, new Date(), new Date()); else create(); } catch { /* the disk is away for a moment */ }
  }, beatMs);
  timer.unref();
  return {
    release: () => {
      clearInterval(timer);
      if (read(file)?.id === me.id) { try { fs.rmSync(file, { force: true }); } catch { /* found left behind next time */ } }
    },
  };
}
