#!/usr/bin/env node
// Starts the packaged app once with an empty data folder and checks what only the real package can show: it opens, its
// page and its API answer, the MCP bridge reaches it, and NODE_OPTIONS is ignored. Needs a desktop session (on Linux
// without one: xvfb-run). The release workflow does this on every system before anything is published.
//   npm run package -- --dir && node scripts/start-packaged.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "release", "out");
const mac = process.platform === "darwin", win = process.platform === "win32";
const folder = path.join(out, win ? "win-unpacked" : mac ? (process.arch === "arm64" ? "mac-arm64" : "mac") : "linux-unpacked");
const bundle = path.join(folder, "KontoMate.app");
const program = win ? path.join(folder, "KontoMate.exe") : mac ? path.join(bundle, "Contents", "MacOS", "KontoMate") : path.join(folder, "kontomate");
const resources = mac ? path.join(bundle, "Contents", "Resources") : path.join(folder, "resources");
const bridge = path.join(resources, "app.asar.unpacked", "dist-electron", "mcp.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-start-"));
const data = path.join(tmp, "data"), read = (f) => fs.readFileSync(path.join(data, f), "utf8");
fs.mkdirSync(data);
fs.writeFileSync(path.join(data, "update.json"), JSON.stringify({ enabled: false }));

// Another program could put this into the environment; it must have no effect on the app or the bridge.
const mark = path.join(tmp, "ran"), foreign = path.join(tmp, "foreign.cjs");
fs.writeFileSync(foreign, `require("node:fs").appendFileSync(${JSON.stringify(mark)}, "x");`);
const env = { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(foreign)}` };
delete env.ELECTRON_RUN_AS_NODE;

const started = [];
const start = (args, more = {}) => {
  const c = spawn(program, args, { env: { ...env, ...more }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  c.text = "";
  c.failed = new Promise((_, no) => { c.on("error", no); c.on("exit", (code, signal) => no(new Error(`${path.basename(program)} ended (${code ?? signal})`))); });
  c.failed.catch(() => {});
  for (const s of [c.stdout, c.stderr]) s.on("data", (d) => { c.text += d; });
  started.push(c);
  return c;
};
/** Asks until there is an answer; stops at once when the program ends. */
const until = (what, child, ask, ms = 120_000) => Promise.race([child.failed, (async () => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const answer = await Promise.resolve().then(ask).catch(() => null);
    if (answer) return answer;
  }
  throw new Error(`No answer after ${ms / 1000} s: ${what}`);
})()]);
const step = (text) => console.log(`✓ ${text}`);

try {
  if (mac) {
    const r = spawnSync("codesign", ["--verify", "--deep", "--strict", bundle], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`The signature is broken, macOS would call the app damaged: ${r.stderr}`);
    step("the ad-hoc signature is whole");
  }

  const app = start([`--data=${data}`]);
  const { port } = await until("the local server", app, () => JSON.parse(read("server.json")));
  const headers = { Cookie: `kontomate_local=${read("token").trim()}`, "Content-Type": "application/json" };
  const html = await until("the page", app, async () => (await fetch(`http://127.0.0.1:${port}/`, { headers })).text());
  if (!html.includes('id="root"')) throw new Error(`Not the app's page: ${html.slice(0, 200)}`);
  const api = await fetch(`http://127.0.0.1:${port}/api/finance`, { method: "POST", headers, body: JSON.stringify({ method: "accounts.list" }) });
  if (api.status !== 200) throw new Error(`The API answers ${api.status}: ${await api.text()}`);
  step(`it answers on port ${port} with an empty data folder`);

  const mcp = start([bridge, "--data", data, "--desktop"], { ELECTRON_RUN_AS_NODE: "1" });
  mcp.stdin.write([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "start-packaged", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => `${JSON.stringify(m)}\n`).join(""));
  await until("the tools of the MCP bridge", mcp, () => mcp.text.includes('"get_overview"'));
  step("the MCP bridge reaches it");

  if (fs.existsSync(mark)) throw new Error("NODE_OPTIONS ran a foreign file");
  step("NODE_OPTIONS has no effect");
} catch (e) {
  console.error(`✗ ${e.message}`);
  for (const c of started) if (c.text) console.error(c.text.slice(-4000));
  try { console.error(read("logs/kontomate.log").slice(-4000)); } catch { /* it didn't get that far */ }
  process.exitCode = 1;
} finally {
  await Promise.all(started.reverse().map((c) => new Promise((r) => {
    if (c.exitCode !== null || c.signalCode) return r();
    // On a Mac it can stay open after being asked to close: say so (GitHub shows ::warning:: on the run's page) and end it.
    const late = setTimeout(() => {
      let log = "";
      try { log = read("logs/kontomate.log").trim().split("\n").slice(-3).join(" / "); } catch { /* none */ }
      console.log(`::warning::${c.spawnargs.includes(bridge) ? "the MCP bridge" : "the app"} was still open 20 s after it was asked to close. Its log ends with: ${log}`);
      c.kill("SIGKILL");
    }, 20_000);
    c.on("exit", () => { clearTimeout(late); r(); });
    c.kill();
  })));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* the system empties its temp folder */ }
}
