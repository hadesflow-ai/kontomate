/**
 * `npm run serve`: KontoMate without the desktop window, for running it from source or on a home server you
 * reach through an SSH tunnel. Open the printed link in a browser on the same computer.
 *
 *   KONTOMATE_DIR   where the data lives (default: ~/.kontomate)
 *   KONTOMATE_PORT  fixed port (default: 8765)
 *   KONTOMATE_DEV_ORIGIN  development only: the Vite dev server allowed to call the API (npm run dev)
 *
 * When it can't start it says why, and what to add (npm run serve -- …):
 *   --restore <backup>   put a backup back first: a name from the backups folder, a file, or "latest"
 *   --new                start without data where there should be some
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startApp } from "./app";
import { resolveAppDir } from "./datadir";
import { consoleHelp, startLanguage, StartError } from "./recovery";

const here = path.dirname(fileURLToPath(import.meta.url));
const baseDir = path.resolve(process.env.KONTOMATE_DIR || path.join(os.homedir(), ".kontomate"));
const appDir = resolveAppDir(baseDir);
const port = Number(process.env.KONTOMATE_PORT || 8765);
const restore = process.argv.indexOf("--restore");

const app = await startApp({
  appDir,
  baseDir,
  allowEmpty: process.argv.includes("--new"),
  restoreFrom: restore > 0 ? process.argv[restore + 1] ?? "" : undefined,
  staticDir: path.resolve(here, "..", "dist"),
  version: process.env.npm_package_version || "dev",
  port,
  devOrigin: process.env.KONTOMATE_DEV_ORIGIN || undefined,
  mcp: { command: process.execPath, args: [path.join(here, "mcp.mjs"), "--data", appDir] },
}).catch((e) => {
  if (!(e instanceof StartError)) throw e;
  console.error(`\n${consoleHelp(e, startLanguage([appDir, baseDir]))}\n`);
  process.exit(1);
});
console.log(`\nOpen KontoMate: ${app.server.openUrl}\n(data: ${appDir})\n`);

let quitting = false;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) { // SIGHUP: the console window was closed
  process.on(sig, async () => {
    if (quitting) return;
    quitting = true;
    await app.close();
    process.exit(0);
  });
}
