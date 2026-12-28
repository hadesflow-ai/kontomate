/**
 * The routes around the user's files: the token of each start, the headers, deleting the backups too, and file
 * dialogs that stay open longer than a request waits. Run: npm run test:server
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { startApp } from "../app";
import { listCopies } from "../backup";
import { createBridgeClient } from "../mcp/bridge";
import { createRoutes, type RouteDeps } from "../routes";
import { check, done } from "./harness";
import { appFolder, root, until, wait } from "./folders";

const dir = appFolder("safety"), backups = path.join(dir, "backups");
const dist = path.join(root, "page");
fs.mkdirSync(dist);
fs.writeFileSync(path.join(dist, "index.html"), `<!doctype html><meta http-equiv="Content-Security-Policy"\n  content="default-src 'self'; object-src 'none';" />`);
const start = () => startApp({ appDir: dir, staticDir: dist, version: "test", log: () => {} });
const token = () => fs.readFileSync(path.join(dir, "token"), "utf8").trim();
type App = Awaited<ReturnType<typeof start>>;
const post = (app: App, route: string, body: unknown, t = token()) => fetch(`${app.server.url}/api/${route}`, {
  method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${t}` }, body: JSON.stringify(body),
});
const json = async (r: Promise<Response>) => (await r).json() as Promise<Record<string, unknown>>;

// --- A token for each start ---
let app = await start();
const old = token();
const call = createBridgeClient({ appDir: dir, version: "test" });
check("the MCP bridge gets an answer", Array.isArray((await call({ action: "tools" })).tools), null);
await app.close();
app = await start();
check("the next start has another token, and the old one opens nothing", token() !== old && (await post(app, "backup", { action: "status" }, old)).status === 401 && (await post(app, "backup", { action: "status" })).status === 200, null);
check("…the bridge goes on without a restart of the AI app", Array.isArray((await call({ action: "tools" })).tools), null);
const late = path.join(root, "late");
fs.mkdirSync(late);
const server = http.createServer((req, res) => {
  const right = req.headers.cookie === "kontomate_local=new";
  fs.writeFileSync(path.join(late, "token"), "new"); // the app started again in between
  res.writeHead(right ? 200 : 401, { "Content-Type": "application/json" }).end(right ? `{"tools":[]}` : `{"error":"unauthorized"}`);
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
fs.writeFileSync(path.join(late, "token"), "old");
fs.writeFileSync(path.join(late, "server.json"), JSON.stringify({ port: (server.address() as AddressInfo).port, pid: process.pid }));
check("…also when the app starts again between reading the token and using it", typeof await createBridgeClient({ appDir: late, version: "test" })({ action: "tools" }).catch((e: Error) => e.message) === "object", null);
server.close();

// --- Headers ---
const sniff = async (r: Promise<Response>) => (await r).headers.get("x-content-type-options") === "nosniff";
check("no answer of the API is read as something else", await sniff(post(app, "backup", { action: "status" })) && await sniff(post(app, "nothing", {})) && await sniff(post(app, "backup", {}, "wrong")), null);
const page = await fetch(app.server.url);
check("the page's policy comes as a header too, and nobody may frame it", page.headers.get("content-security-policy") === "default-src 'self'; object-src 'none'; frame-ancestors 'none';" && (await page.text()).startsWith("<!doctype html>"), page.headers.get("content-security-policy"));

// --- Delete everything, with and without the backups ---
await app.db.finance("transactions.add", { amount: -1, description: "SECRETSHOP", booked_at: "2026-12-01" });
await post(app, "backup", { action: "now" });
for (const n of ["pre-upgrade-0.1.0-20261201-080000", "unreadable-20261202-080000"]) fs.mkdirSync(path.join(backups, n));
fs.writeFileSync(path.join(backups, "my notes.txt"), "mine");
const status = await json(post(app, "backup", { action: "status" }));
check("Settings knows how many copies of the data there are", Number(status.copies) >= 3 && status.outside_profile === false && !("backup_failed" in status), status);
let r = await json(post(app, "data-delete", { confirm: "ИЗТРИЙ" }));
check("deleting everything keeps the backups, makes one more and says so", Number(r.copies_left) === Number(status.copies) + 1 && listCopies(backups).some((c) => c.kind === "delete"), r);
r = await json(post(app, "data-delete", { confirm: "ИЗТРИЙ", backups: true }));
check("…with the backups, no copy is left, but the user's own files are", r.copies_left === 0 && fs.readdirSync(backups).join() === "my notes.txt", [r, fs.readdirSync(backups)]);
const holds = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(d, e.name);
  try { return e.isDirectory() ? holds(p) : fs.readFileSync(p).includes("SECRETSHOP") ? [p] : []; } catch { return []; } // deleted meanwhile
});
const t0 = Date.now();
while (holds(path.join(dir, "data")).length && Date.now() - t0 < 30_000) await wait(500);
check("…and a moment later the data is gone from the files too", holds(path.join(dir, "data")).length === 0, holds(path.join(dir, "data")));

// The first daily backup comes ten seconds after a start. This start has a full disk from the beginning, however slow the computer is.
await app.close();
for (const c of listCopies(backups)) fs.rmSync(path.join(backups, c.name), { recursive: true, force: true }); // a copy of today would do
const openSync = fs.openSync;
fs.openSync = ((p: string, ...a: unknown[]) => { if (String(p).includes("backups")) throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" }); return (openSync as (...x: unknown[]) => number)(p, ...a); }) as typeof fs.openSync;
app = await start();
await until(async () => (await json(post(app, "backup", { action: "status" }))).backup_failed !== undefined, 60_000);
fs.openSync = openSync;
check("a daily backup that fails is no secret", (await json(post(app, "backup", { action: "status" }))).backup_failed === "disk_full", await json(post(app, "backup", { action: "status" })));
await post(app, "backup", { action: "now" });
check("…and a backup by hand settles it", !("backup_failed" in await json(post(app, "backup", { action: "status" }))), await json(post(app, "backup", { action: "status" })));
await app.close();

// --- File dialogs ---
let picks = 0, restarts = 0;
let choose: (f: string | null) => void = () => {};
const pick = () => { picks += 1; return new Promise<string | null>((ok) => { choose = ok; }); };
const files: RouteDeps["files"] = { appDir: dir, backupDir: backups, desktop: { baseDir: dir, restart: () => { restarts += 1; }, pickFile: pick, pickFolder: pick } };
const route = createRoutes({ db: app.db, files, version: "0.2.0", dialogWaitMs: 40 })["POST /api/backup"];
let a = await route({ action: "restore" });
check("a dialog that stays open: the page is told to wait", a[0] === 200 && (a[1] as { waiting: boolean }).waiting === true && picks === 1, a);
a = await route({ action: "restore" });
check("…a second click doesn't open a second one", (a[1] as { waiting: boolean }).waiting === true && picks === 1, [a, picks]);
const text = path.join(root, "notes.txt");
fs.writeFileSync(text, "hello");
choose(text);
a = await route({ action: "wait" });
check("…and the outcome is there when the page asks: here a wrong file", a[0] === 400 && (a[1] as { error: string }).error === "restore_invalid_file" && restarts === 0, a);
a = await route({ action: "wait" });
check("…once", (a[1] as { cancelled?: boolean }).cancelled === true, a);
await route({ action: "restore" });
choose(null); // cancelled, but the page is gone and never asks
await wait(10);
const next = route({ action: "move" });
check("a later click opens a new dialog, whatever became of the last one", picks === 3, picks);
choose(path.join(root, "new place"));
a = await next;
await wait(400);
check("a quick choice is answered at once", (a[1] as { restarting?: boolean; target?: string }).restarting === true && restarts === 1, a);

done();
