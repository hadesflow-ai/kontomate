/** Throwaway app folders in the system's temp folder. Tests never touch a real data folder. */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyTree } from "../files";

export const root = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-test-"));
export const staticDir = path.join(root, "dist");
fs.mkdirSync(staticDir);
fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html>");
process.on("exit", () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a file still open on Windows: the system cleans its temp folder */ } });

/** A folder with a ready database in it (the demo data), copied from the one the test run made. */
export function appFolder(name: string): string {
  const template = process.env.KONTOMATE_TEST_TEMPLATE;
  if (!template || !fs.existsSync(template)) throw new Error("run this through npm run test:server");
  const dir = path.join(root, name);
  copyTree(template, dir);
  return dir;
}

/** The built `npm run serve` server or MCP bridge, for tests that need a second process. */
export const bin = (name: "serve" | "mcp") => path.join(process.env.KONTOMATE_TEST_BIN ?? "", `${name}.mjs`);

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until a condition holds; false after the time limit. */
export async function until(ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (await ok()) return true;
  return false;
}

const started: ChildProcess[] = [];
process.on("exit", () => { for (const c of started) c.kill("SIGKILL"); });

/** `npm run serve` for a folder, in its own process and without network. */
export function serve(dir: string, ...args: string[]) {
  const offline = "data:text/javascript,globalThis.fetch=async()=>{throw%20new%20Error('offline')}";
  const child = spawn(process.execPath, ["--import", offline, bin("serve"), ...args], { env: { ...process.env, KONTOMATE_DIR: dir, KONTOMATE_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
  let ended = false;
  const exit = new Promise<number | null>((r) => child.on("close", (code) => { ended = true; r(code); }));
  started.push(child);
  const api = async (route: string, body: Record<string, unknown>) => {
    const { port } = JSON.parse(fs.readFileSync(path.join(dir, "server.json"), "utf8")) as { port: number };
    const token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
    const r = await fetch(`http://127.0.0.1:${port}/api/${route}`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${token}` }, body: JSON.stringify(body) });
    return await r.json() as Record<string, unknown>;
  };
  return {
    child, exit, api,
    out: () => out,
    /** True once it serves the app, false when it ended instead. GitHub's Windows machines can need a minute for it. */
    ready: until(() => ended || out.includes("Open KontoMate:"), 180_000).then((ok) => ok && !ended),
    /** As a crash or a power cut ends it. */
    kill: () => { child.kill("SIGKILL"); return exit; },
    /** Transactions in the account. */
    count: async () => Number((await api("finance", { method: "transactions.list", params: { from: "2000-01-01", limit: 1 } })).total),
  };
}
