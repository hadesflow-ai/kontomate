/**
 * The MCP bridge's entry (dist-electron/mcp.mjs), started by an AI app over stdio:
 *
 *   KontoMate.exe  dist-electron/mcp.mjs --data <dir> --desktop [--app <folder>]   with ELECTRON_RUN_AS_NODE=1
 *   node           dist-electron/mcp.mjs --data <dir>                              for `npm run serve` setups
 *
 * If KontoMate isn't running, it starts it for the same data folder: the desktop app (with its window, and without
 * ELECTRON_RUN_AS_NODE, so the OS key store can read the user's keys), or `serve.mjs` in the background.
 */
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveAppDir } from "../datadir";
import { runBridge } from "./bridge";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
// The folder given (or the default); if the user moved the data, it holds a pointer to the new place.
const baseDir = path.resolve(arg("--data") || process.env.KONTOMATE_DIR || path.join(os.homedir(), ".kontomate"));
const appDir = () => resolveAppDir(baseDir);
const desktop = process.argv.includes("--desktop");
const appFolder = arg("--app");

function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = desktop
    ? [...(appFolder ? [appFolder] : []), `--data=${baseDir}`]
    : [path.join(here, "serve.mjs")];
  if (!desktop) env.KONTOMATE_DIR = baseDir;
  spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: !desktop, env }).unref();
}

await runBridge({ appDir, version: process.env.KONTOMATE_VERSION || process.env.npm_package_version || "dev", launch });
process.exit(0);
