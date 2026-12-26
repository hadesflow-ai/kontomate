/**
 * Updates from GitHub Releases (electron-updater), the app's only call home. On by default, switch in Settings.
 *
 * - Windows (NSIS) and Linux (AppImage): download in the background, install when the app quits or on "Restart now".
 * - macOS: an unsigned app can't replace itself, so only the check runs and Settings links to the download page.
 * - Not packaged (development) or a .deb install: no updater (status "unsupported").
 * The switch lives in <appDir>/update.json, not the database, so it is read before anything else starts.
 */
import fs from "node:fs";
import path from "node:path";
import { writeFileSafe } from "../server/files";
import type { UpdateHooks, UpdateStatus } from "../server/update";

export const RELEASES_URL = "https://github.com/hadesflow-ai/kontomate/releases/latest";
const FIRST_CHECK_MS = 30_000;
const EVERY_MS = 6 * 60 * 60_000;

export async function createUpdater(opts: {
  appDir: string; version: string; packaged: boolean; platform: NodeJS.Platform; log: (m: string) => void;
  /** Runs before the installer starts: closes the database, so nothing is cut off mid-write. */
  beforeInstall?: () => Promise<void>;
}): Promise<UpdateHooks> {
  const file = path.join(opts.appDir, "update.json");
  const readEnabled = () => {
    try { return (JSON.parse(fs.readFileSync(file, "utf8")) as { enabled?: boolean }).enabled !== false; } catch { return true; }
  };
  const status: UpdateStatus = {
    version: opts.version, enabled: readEnabled(), state: "idle", mode: opts.platform === "darwin" ? "notify" : "install",
    releases_url: RELEASES_URL,
  };
  // A .deb or rpm install has no APPIMAGE variable and can't update itself.
  const supported = opts.packaged && (opts.platform !== "linux" || !!process.env.APPIMAGE);
  if (!supported) {
    status.state = "unsupported";
    return { status: () => ({ ...status }), check: async () => ({ ...status }), setEnabled: (on) => { status.enabled = on; save(on); }, install: () => {} };
  }

  const { autoUpdater } = (await import("electron-updater")).default ?? (await import("electron-updater"));
  autoUpdater.autoDownload = status.mode === "install";
  autoUpdater.autoInstallOnAppQuit = status.mode === "install";
  autoUpdater.logger = { info: (m: unknown) => opts.log(`update: ${m}`), warn: (m: unknown) => opts.log(`update: ${m}`),
    error: (m: unknown) => opts.log(`update error: ${m}`), debug: () => {} } as never;

  autoUpdater.on("checking-for-update", () => { status.state = "checking"; status.error = undefined; });
  autoUpdater.on("update-not-available", () => { status.state = "latest"; status.checked_at = new Date().toISOString(); });
  autoUpdater.on("update-available", (info) => {
    status.available = info.version;
    status.checked_at = new Date().toISOString();
    status.state = status.mode === "install" ? "downloading" : "available";
  });
  autoUpdater.on("download-progress", (p) => { status.progress = Math.round(p.percent); });
  autoUpdater.on("update-downloaded", (info) => { status.available = info.version; status.state = "ready"; });
  const failed = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    // Before the first release there is nothing to update to: that is "latest", not an error.
    if (/No published versions/i.test(msg)) { status.state = "latest"; status.checked_at = new Date().toISOString(); return; }
    status.state = "error";
    status.error = msg;
  };
  autoUpdater.on("error", failed);

  const check = async () => {
    try { await autoUpdater.checkForUpdates(); } catch (e) { failed(e); }
    return { ...status };
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  const schedule = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (!status.enabled) return;
    setTimeout(() => { if (status.enabled) void check(); }, FIRST_CHECK_MS);
    timer = setInterval(() => { if (status.enabled) void check(); }, EVERY_MS);
  };
  function save(on: boolean) { writeFileSafe(file, JSON.stringify({ enabled: on })); }
  schedule();

  return {
    status: () => ({ ...status }),
    check,
    setEnabled: (on) => {
      status.enabled = on;
      save(on);
      autoUpdater.autoInstallOnAppQuit = on && status.mode === "install";
      schedule();
    },
    install: () => {
      if (status.state !== "ready") return;
      void (opts.beforeInstall?.() ?? Promise.resolve()).finally(() => autoUpdater.quitAndInstall());
    },
  };
}
