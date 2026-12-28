/**
 * Restore a backup and move the data folder (Settings → Your data), against a real app in a temp folder. The desktop
 * hooks are fakes: "restart" closes the app, runs the step Electron would run, and starts it again the same way.
 * Run: npm run test:server
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startApp, type DesktopHooks, type RunningApp } from "../app";
import { cloudFolder, resolveAppDir } from "../datadir";
import { check, done } from "./harness";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-datadir-test-"));
const base = path.join(tmp, "userData");
const staticDir = path.join(tmp, "dist");
fs.mkdirSync(staticDir);
fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html>");

let picked: string | null = null;
let pendingRestart: Promise<void> | null = null;
let app: RunningApp;

const hooks: DesktopHooks = {
  baseDir: base,
  restart: (after) => {
    pendingRestart = (async () => {
      await app.close();
      after?.();
      app = await start();
    })();
  },
  pickFile: async () => picked,
  pickFolder: async () => picked,
};
const start = () => startApp({ appDir: resolveAppDir(base), staticDir, version: "test", desktop: hooks });

async function api(body: Record<string, unknown>) {
  const token = fs.readFileSync(path.join(app.appDir, "token"), "utf8").trim();
  const r = await fetch(`http://127.0.0.1:${app.server.port}/api/backup`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${token}` }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
async function post(route: string, body: Record<string, unknown>) {
  const token = fs.readFileSync(path.join(app.appDir, "token"), "utf8").trim();
  const r = await fetch(`http://127.0.0.1:${app.server.port}/api/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${token}` }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
async function restarted() {
  for (let i = 0; i < 50 && !pendingRestart; i++) await new Promise((r) => setTimeout(r, 50));
  await pendingRestart;
  pendingRestart = null;
}
const count = async (d: string) => (await app.db.one<{ n: number }>("SELECT count(*)::int AS n FROM transactions WHERE description = $1", [d]))?.n;
const today = new Date().toISOString().slice(0, 10);

app = await start();
try {
  // --- The static files stay inside dist/ (an encoded ../ to a sibling folder named dist-… is refused) ---
  fs.mkdirSync(path.join(tmp, "dist-electron"));
  fs.writeFileSync(path.join(tmp, "dist-electron", "secret.txt"), "not for the web");
  const page = (p: string) => fetch(`http://127.0.0.1:${app.server.port}${p}`).then(async (r) => ({ status: r.status, text: await r.text() }));
  check("the app page is served", (await page("/")).text === "<!doctype html>", null);
  const sibling = await page("/..%2Fdist-electron%2Fsecret.txt");
  check("a sibling folder can't be reached", sibling.status === 404 && !sibling.text.includes("not for the web"), sibling);
  const sibling2 = await page("/..%5Cdist-electron%5Csecret.txt");
  check("…not with backslashes either", sibling2.status === 404 && !sibling2.text.includes("not for the web"), sibling2);
  check("a broken escape is a 400", (await page("/%E0%A4%A")).status === 400, null);

  // --- Restore ---
  await app.db.finance("transactions.add", { amount: -10, description: "Before backup", booked_at: today });
  const made = await api({ action: "now" });
  const backupName = String(made.body.file);
  await app.db.finance("transactions.add", { amount: -20, description: "After backup", booked_at: today });

  let st = await api({ action: "status" });
  check("status offers restore and move on the desktop", st.body.can_restore === true && st.body.can_move === true, st.body);

  const notGz = path.join(tmp, "notes.txt");
  fs.writeFileSync(notGz, "hello");
  picked = notGz;
  let r = await api({ action: "restore" });
  check("a file that isn't a backup is refused", r.status === 400 && r.body.error === "restore_invalid_file", r);
  check("…and nothing restarts", pendingRestart === null && !fs.existsSync(path.join(app.appDir, "restore.json")), null);
  // A file the system won't let the app read (another program holds it, a broken stick).
  const readFile = fs.readFileSync;
  fs.readFileSync = ((f: string, ...o: unknown[]) => {
    if (f === notGz) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${f}'`), { code: "EBUSY" });
    return (readFile as (...a: unknown[]) => unknown)(f, ...o);
  }) as typeof fs.readFileSync;
  r = await api({ action: "restore" });
  fs.readFileSync = readFile;
  check("a file that can't be read: a text, not the system's message", r.status === 400 && r.body.error === "restore_failed", r);
  picked = null;
  r = await api({ action: "restore" });
  check("cancelling the file picker changes nothing", r.body.cancelled === true, r);
  r = await api({ action: "restore", name: "../../etc/passwd" });
  check("only a backup from the list can be named", r.body.error === "restore_file_missing", r);

  r = await api({ action: "restore", name: backupName });
  check("restore from the list restarts", r.body.restarting === true, r);
  await restarted();
  check("after the restart, the backup's data is back", await count("Before backup") === 1 && await count("After backup") === 0, null);
  st = await api({ action: "status" });
  check("Settings is told which backup was restored", (st.body.last_start as { restored?: string }).restored === backupName, st.body.last_start);
  const aside = fs.readdirSync(path.join(app.appDir, "backups")).filter((n) => n.startsWith("before-restore-"));
  check("the data from before the restore is kept aside", aside.length === 1 && fs.existsSync(path.join(app.appDir, "backups", aside[0], "PG_VERSION")), aside);

  // A broken backup: the old data comes back.
  const broken = path.join(tmp, "broken.tar.gz");
  fs.writeFileSync(broken, Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from("not really a tarball")]));
  picked = broken;
  r = await api({ action: "restore" });
  check("a gzip file that isn't a KontoMate backup is refused up front", r.body.error === "restore_invalid_file", r);
  // …and if one gets past that (a note written by hand), the start finds it and keeps the data.
  fs.writeFileSync(path.join(app.appDir, "restore.json"), JSON.stringify({ file: broken }));
  hooks.restart();
  await restarted();
  st = await api({ action: "status" });
  check("a backup that can't be opened leaves the data as it was", await count("Before backup") === 1
    && (st.body.last_start as { failed?: string }).failed === "restore_failed", st.body.last_start);

  // --- Move ---
  fs.writeFileSync(path.join(base, "Chromium-cache"), "the system's own file stays");
  const elsewhere = path.join(tmp, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, "someone else's file"), "x");
  picked = elsewhere;
  r = await api({ action: "move" });
  check("a folder that isn't empty gets a KontoMate folder inside", r.body.restarting === true && r.body.target === path.join(elsewhere, "KontoMate"), r);
  await restarted();
  const moved = path.join(elsewhere, "KontoMate");
  check("the app now runs from the new folder", app.appDir === moved && resolveAppDir(base) === moved, app.appDir);
  check("…with the same data", await count("Before backup") === 1, null);
  check("the old copy is removed after the start, the system's own files stay", !fs.existsSync(path.join(base, "data"))
    && !fs.existsSync(path.join(base, "token")) && fs.existsSync(path.join(base, "Chromium-cache")), fs.readdirSync(base));
  check("the MCP bridge finds the moved app through the pointer", fs.existsSync(path.join(resolveAppDir(base), "server.json")), null);

  picked = moved;
  r = await api({ action: "move" });
  check("moving to where the data already is is refused", r.body.error === "move_same", r);
  picked = path.join(moved, "data");
  r = await api({ action: "move" });
  check("moving inside the data folder is refused", r.body.error === "move_inside", r);
  const listed = fs.readdirSync, locked = path.join(tmp, "locked");
  fs.mkdirSync(locked);
  fs.readdirSync = ((d: string, ...o: unknown[]) => {
    if (String(d).startsWith(locked)) throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${d}'`), { code: "EPERM" });
    return (listed as (...a: unknown[]) => unknown)(d, ...o);
  }) as typeof fs.readdirSync;
  picked = locked;
  r = await api({ action: "move" });
  fs.readdirSync = listed;
  check("a folder the system won't open: a text, not the system's message", r.status === 400 && r.body.error === "move_copy_failed", r);

  // A cloud-synced folder needs a second yes.
  check("cloud folders are recognised", cloudFolder("C:/Users/me/OneDrive - Firma/Finanzen", {}) === "OneDrive"
    && cloudFolder("/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/My Drive/x", {}) === "Google Drive"
    && cloudFolder("/home/me/Dropbox/kontomate", {}) === "Dropbox"
    && cloudFolder("D:/Sync/Files", { OneDrive: "D:/Sync" }) === "OneDrive"
    && cloudFolder("/home/me/Documents/KontoMate", {}) === null, null);
  r = await api({ action: "move_confirm" });
  check("confirming a move nobody asked for is refused", r.body.error === "move_expired", r);
  const cloudDir = path.join(tmp, "Dropbox", "KontoMate");
  picked = cloudDir;
  r = await api({ action: "move" });
  check("a cloud-synced folder is named and waits for a second yes", r.body.cloud === "Dropbox" && r.body.target === cloudDir && !r.body.restarting
    && pendingRestart === null, r);
  r = await api({ action: "move_confirm" });
  check("after the yes the move runs", r.body.restarting === true && r.body.target === cloudDir, r);
  await restarted();
  check("the app runs from the cloud folder", app.appDir === cloudDir && await count("Before backup") === 1, app.appDir);
  r = await api({ action: "move_confirm" });
  check("a yes is used only once", r.body.error === "move_expired", r);

  // And back to the default place, which also holds the system's files.
  picked = base;
  r = await api({ action: "move" });
  check("moving back to the default folder is allowed", r.body.restarting === true && r.body.target === base, r);
  await restarted();
  check("back home: data there, pointer gone, moved copy removed", app.appDir === base && await count("Before backup") === 1
    && !fs.existsSync(path.join(base, "location.json")) && !fs.existsSync(path.join(moved, "data")), fs.readdirSync(base));

  // --- Delete all data: with the app lock on it needs the password, and a backup comes first ---
  r = await post("lock", { action: "set", password: "correct horse", idle_minutes: 0 });
  check("the app lock is on", r.body.enabled === true, r);
  await post("lock", { action: "lock" });
  r = await post("lock", { action: "status" });
  check("the lock screen can say where the data is", r.body.locked === true && r.body.folder === app.appDir, r);
  await post("lock", { action: "unlock", password: "correct horse" });
  r = await post("data-delete", { confirm: "ИЗТРИЙ" });
  check("delete all without the lock password is refused", r.body.error === "wrong_password" && await count("Before backup") === 1, r);
  r = await post("data-delete", { confirm: "ИЗТРИЙ", password: "correct horse" });
  check("delete all with the lock password deletes", r.status === 200 && await count("Before backup") === 0, r);
  st = await api({ action: "status" });
  const kept = (st.body.backups as { name: string }[]).find((b) => b.name.endsWith("-before-delete.tar.gz"));
  check("a backup was made first and is offered for restore", !!kept, st.body.backups);
  r = await api({ action: "restore", name: kept?.name });
  check("restoring it restarts", r.body.restarting === true, r);
  await restarted();
  r = await post("lock", { action: "unlock", password: "correct horse" });
  check("…and brings the data back", r.body.locked === false && await count("Before backup") === 1, r);
  await post("lock", { action: "remove", current: "correct horse" });
} finally {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
