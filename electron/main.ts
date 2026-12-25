/**
 * The KontoMate desktop app (Electron main process).
 *
 * Starts the local app (server/app.ts: database on disk, backups, jobs, web server on 127.0.0.1) and shows it in a
 * window. Nothing is sent anywhere except the requests the user's own features need (prices, their AI key, their
 * bank or platform keys).
 *
 * - One instance only: the database is a folder only one process may open. A second start focuses the window.
 * - Quitting closes the database cleanly; a crash or power cut is covered by Postgres' own write-ahead log (flushed
 *   to the disk after each change, server/storage.ts) and the daily backups.
 * - A start that fails asks what to do (electron/recover.ts). The updater runs before the database, so a version that
 *   can't start still gets its fix.
 * - AI apps (MCP) start this same executable with ELECTRON_RUN_AS_NODE=1 and dist-electron/mcp.mjs: plain Node
 *   with stdio (a GUI process on Windows has none), no window, no database. See server/mcp/cli.ts.
 * - `--data=<dir>` picks the data folder.
 */
import { app, BrowserWindow, dialog, Notification, safeStorage, shell, Menu } from "electron";
import path from "node:path";
import { makeLogger, startApp, type RunningApp } from "../server/app";
import { PLAIN_CODEC, type KeyCodec } from "../server/ai/config";
import { bringUpdateSwitch, isThere, resolveAppDir } from "../server/datadir";
import { explain, startLanguage, toStartError } from "../server/recovery";
import type { UpdateHooks } from "../server/update";
import { recover } from "./recover";
import { createUpdater } from "./updater";

/**
 * The AI key at rest, encrypted with the operating system's key store (DPAPI, Keychain, libsecret). On Linux
 * without a keyring Electron falls back to a fixed key ("basic_text"): that counts as plain, and Settings says so.
 */
function keyCodec(): KeyCodec {
  if (!safeStorage.isEncryptionAvailable()) return PLAIN_CODEC;
  if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") return PLAIN_CODEC;
  return {
    secure: true,
    encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
    decrypt: (stored) => safeStorage.decryptString(Buffer.from(stored, "base64")),
  };
}

app.setName("KontoMate");
// KONTOMATE_DIR: keep the data somewhere else (development, a second profile, a USB stick).
if (process.env.KONTOMATE_DIR) app.setPath("userData", path.resolve(process.env.KONTOMATE_DIR));
const dataArg = process.argv.find((a) => a.startsWith("--data="));
if (dataArg) app.setPath("userData", path.resolve(dataArg.slice("--data=".length)));
const isMac = process.platform === "darwin";

/**
 * How AI apps start the MCP bridge on this install. The bridge file is unpacked from the app archive in the installed
 * app (electron-builder asarUnpack), since plain Node can't import from inside it. `--app` is what the bridge passes
 * to this executable to open KontoMate when it isn't running (development needs the app folder; installed, nothing).
 */
function mcpCommand() {
  const bridge = path.join(app.getAppPath().replace(/app\.asar$/, "app.asar.unpacked"), "dist-electron", "mcp.mjs");
  const args = [bridge, "--data", app.getPath("userData"), "--desktop"];
  if (!app.isPackaged) args.push("--app", app.getAppPath());
  return { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: "1", KONTOMATE_VERSION: app.getVersion() } };
}

let win: BrowserWindow | null = null;
let running: RunningApp | null = null;
let quitting = false;
/** The icon was clicked while the app was still closing: open it again after that. */
let reopen = false;
const update: { current: UpdateHooks | null } = { current: null };

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (quitting) { reopen = true; return; }
    if (!win) { createWindow(); return; }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(boot).catch(fatal);
}

function fatal(e: unknown) {
  running?.log(`fatal: ${e instanceof Error ? e.stack : e}`);
  const baseDir = app.getPath("userData"), folder = resolveAppDir(baseDir);
  const { title, text } = explain(toStartError(e, { folder }), startLanguage([folder, baseDir], app.getLocale()));
  dialog.showErrorBox(title, text);
  app.quit(); // with exit code 0, or a downloaded update isn't installed
}

/** A new process with the same start options; a downloaded update is installed on the way. */
function relaunch() {
  if (update.current?.status().state === "ready") return update.current.install();
  app.relaunch();
  app.exit(0);
}

async function boot() {
  if (!isMac) Menu.setApplicationMenu(null);
  const baseDir = app.getPath("userData");
  let allowEmpty = false;
  while (!running) {
    // The data may have been moved elsewhere (Settings → Your data → Move); userData then holds only a pointer.
    const appDir = resolveAppDir(baseDir);
    const log = makeLogger(appDir);
    bringUpdateSwitch(baseDir, appDir);
    // Without the folder the switch for updates can't be read, so nothing is looked up then.
    if (isThere(baseDir, appDir)) update.current ??= await createUpdater({
      appDir, version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, log,
      // Close the database before the installer runs; then the updater quits the app itself.
      beforeInstall: async () => { quitting = true; await running?.close(); },
    }).catch((e) => { log(`updater not started: ${(e as Error).message}`); return null; });
    try {
      running = await open(baseDir, appDir, allowEmpty, log);
    } catch (e) {
      const next = await recover({
        error: toStartError(e, { folder: appDir, version: app.getVersion() }), baseDir, version: app.getVersion(),
        lang: startLanguage([appDir, baseDir], app.getLocale()), updates: update.current, pickFile, pickFolder,
        ask: async (box) => (await dialog.showMessageBox({ ...box, title: "KontoMate", defaultId: 0, cancelId: box.buttons.length - 1 })).response,
        openPage: (url) => { void shell.openExternal(url); },
      });
      if (next === "quit") return app.quit();
      if (next === "install") return update.current?.install();
      if (next === "restart") return relaunch();
      allowEmpty = next === "empty";
    }
  }
  createWindow();
  app.on("activate", () => { if (!win) createWindow(); });
}

async function pickFile() {
  const r = await dialog.showOpenDialog(win ?? undefined as never, {
    properties: ["openFile"], filters: [{ name: "KontoMate backup", extensions: ["gz"] }],
  });
  return r.canceled ? null : r.filePaths[0] ?? null;
}
async function pickFolder() {
  const r = await dialog.showOpenDialog(win ?? undefined as never, { properties: ["openDirectory", "createDirectory"] });
  return r.canceled ? null : r.filePaths[0] ?? null;
}

function open(baseDir: string, appDir: string, allowEmpty: boolean, log: (m: string) => void): Promise<RunningApp> {
  return startApp({
    update,
    appDir,
    baseDir,
    allowEmpty,
    log,
    staticDir: path.join(app.getAppPath(), "dist"),
    version: app.getVersion(),
    reveal: (p) => { void shell.openPath(p); },
    keyCodec: keyCodec(),
    mcp: mcpCommand(),
    desktop: {
      baseDir,
      restart: (after) => {
        if (quitting || !running) return;
        quitting = true;
        running.close(after).finally(relaunch);
      },
      pickFile,
      pickFolder,
    },
    onNotify: (items) => {
      if (!Notification.isSupported() || win?.isFocused()) return;
      for (const n of items) {
        const note = new Notification({ title: n.title, body: n.body });
        note.on("click", () => {
          if (!win || !running) return;
          win.show();
          win.focus();
          if (n.link?.startsWith("/")) win.loadURL(`${running.server.url}${n.link}`);
        });
        note.show();
      }
    },
  });
}

function createWindow() {
  if (!running) return;
  const origin = running.server.url;
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 380,
    minHeight: 560,
    title: "KontoMate",
    backgroundColor: "#f5f5f2",
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => { win = null; });

  // Links to anything but the app open in the user's browser; the window never navigates away from the app.
  // Compared by exact origin: a prefix test would let http://127.0.0.1:5000 match http://127.0.0.1:50001.
  const isApp = (url: string) => {
    try { return new URL(url).origin === origin; } catch { return false; }
  };
  const external = (url: string) => {
    if (/^https?:\/\//i.test(url) && !isApp(url)) shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => {
    if (!isApp(url)) { e.preventDefault(); external(url); }
  });
  // The app asks for the camera (statement photos) and the microphone (speaking to the assistant); nothing else.
  win.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "media" || permission === "clipboard-sanitized-write"));

  win.loadURL(running.server.openUrl);
}

app.on("window-all-closed", () => {
  if (!isMac) app.quit();
});

app.on("before-quit", (e) => {
  if (quitting || !running) return;
  e.preventDefault();
  quitting = true;
  running.close().finally(() => {
    if (reopen && update.current?.status().state !== "ready") app.relaunch();
    app.quit(); // app.quit, not exit: the updater installs on the quit event
  });
});
