#!/usr/bin/env node
// npm run dev: the real local server (server/, data in ./.kontomate-dev) behind Vite with hot reload.
//   - bundles server/ (esbuild) and starts it on 127.0.0.1 (a free port) with that data folder;
//   - Vite on http://localhost:8080 (or --port N) proxies /api and /__open to it;
//   - prints the link that opens the app (it carries the local token once, then a cookie keeps it).
// npm run dev:mock (= --fresh): a new, throw-away data folder filled with the demo data (demo.load);
// add -- --empty for a brand-new account (welcome guide). Server changes need a restart.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const VITE_PORT = Number(arg("--port", 8080));
const fresh = process.argv.includes("--fresh");
const empty = process.argv.includes("--empty");
const dataDir = path.join(root, fresh ? ".kontomate-dev-mock" : ".kontomate-dev");
if (fresh) {
  // The server refuses a folder that is in use (server/in-use.ts); it must not be deleted under the other one either.
  let pid = 0;
  try { pid = JSON.parse(fs.readFileSync(path.join(dataDir, "running.lock"), "utf8")).pid; process.kill(pid, 0); } catch { pid = 0; }
  if (pid) { console.error(`npm run dev:mock is already running (pid ${pid}). Close it first.`); process.exit(1); }
  fs.rmSync(dataDir, { recursive: true, force: true });
}

await new Promise((resolve, reject) => {
  const b = spawn(process.execPath, [path.join(root, "scripts/build-desktop.mjs")], { cwd: root, stdio: "inherit" });
  b.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`server build failed (${code})`))));
});
fs.mkdirSync(path.join(root, "dist"), { recursive: true }); // the server serves dist/; Vite serves the app in dev

// The local server takes any free port (KONTOMATE_PORT=0) and prints it in its "Open KontoMate:" line.
const server = spawn(process.execPath, [path.join(root, "dist-electron/serve.mjs")], {
  cwd: root,
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, KONTOMATE_DIR: dataDir, KONTOMATE_PORT: "0", KONTOMATE_DEV_ORIGIN: `http://localhost:${VITE_PORT}` },
});
const apiPort = await new Promise((resolve, reject) => {
  let out = "";
  server.stdout.on("data", (d) => {
    out += String(d);
    const m = out.match(/Open KontoMate: http:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) resolve(Number(m[1]));
    process.stdout.write(String(d).replace(/^Open KontoMate:.*$/m, ""));
  });
  server.on("exit", (code) => reject(new Error(`the local server stopped (${code})`)));
});
const stop = () => { server.kill(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const target = `http://127.0.0.1:${apiPort}`;
const vite = await createServer({
  root,
  configFile: path.join(root, "vite.config.ts"),
  server: {
    port: VITE_PORT,
    strictPort: true,
    proxy: { "/api": { target, changeOrigin: true }, "/__open": { target, changeOrigin: true } },
  },
});
await vite.listen();
// The token exists once the server has started.
for (let i = 0; i < 100 && !fs.existsSync(path.join(dataDir, "token")); i++) await new Promise((r) => setTimeout(r, 100));
const token = fs.readFileSync(path.join(dataDir, "token"), "utf8").trim();
if (fresh && !empty) {
  for (let i = 0; i < 300; i++) {
    const r = await fetch(`${target}/api/finance`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `kontomate_local=${token}` },
      body: JSON.stringify({ method: "demo.load", params: {} }),
    }).catch(() => null);
    if (r?.ok) { console.log("  Demo data loaded."); break; }
    await new Promise((res) => setTimeout(res, 200));
  }
}
console.log(`\n  Open KontoMate (dev): http://localhost:${VITE_PORT}/__open?t=${encodeURIComponent(token)}\n  Data: ${dataDir}\n`);
