/**
 * One process per data folder: a second one is turned away and says why, a lock left by a crash never gets in the
 * way, and the MCP bridge waits for an app that is starting instead of starting another. Run: npm run test:server
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { holdFolder, inUse } from "../in-use";
import { createBridgeClient } from "../mcp/bridge";
import { check, done } from "./harness";

const quiet = () => {};
if (process.argv[2] === "child") {
  const r = await holdFolder(process.argv[3], { log: quiet });
  console.log("by" in r ? "refused" : "holds");
  if (!("by" in r)) await new Promise((x) => setTimeout(x, 1_500));
  process.exit(0);
}

const { appFolder, root, serve, until, wait } = await import("./folders");
let n = 0;
const folder = () => { const d = path.join(root, `hold-${n++}`); fs.mkdirSync(d); return d; };
const lock = (dir: string) => path.join(dir, "running.lock");
/** A lock as another process left it, last touched `ago` ms ago. */
function left(dir: string, holder: Partial<{ id: string; pid: number; host: string; platform: string }>, ago = 0) {
  fs.writeFileSync(lock(dir), JSON.stringify({ id: "other", pid: process.pid, host: os.hostname(), platform: process.platform, ...holder }));
  fs.utimesSync(lock(dir), new Date(Date.now() - ago), new Date(Date.now() - ago));
}
const hold = async (dir: string, more: { beatMs?: number; onLost?: () => void } = {}) => {
  const t0 = Date.now(), r = await holdFolder(dir, { log: quiet, ...more });
  if (!("by" in r)) r.release();
  return { by: "by" in r ? r.by : null, ms: Date.now() - t0 };
};
const dead = spawnSync(process.execPath, ["-e", ""]).pid; // a process that has ended

// --- The real thing: two servers on one folder ---
const dir = appFolder("two");
const first = serve(dir);
await until(() => fs.existsSync(lock(dir)), 20_000);
const early = serve(dir); // while the first one is still starting
check("the first one runs", await first.ready, first.out());
check("one started at the same time ends and names the other", await early.exit === 1 && early.out().includes(`pid ${first.child.pid}`) && early.out().includes("Your data is already open"), early.out().slice(-500));
const second = serve(dir);
check("one started later too", await second.exit === 1 && second.out().includes(dir), second.out().slice(-500));
check("the first one goes on undisturbed", await first.count() > 30 && inUse(dir), null);
await first.kill();
check("after a crash the lock is still there, but nobody holds it", fs.existsSync(lock(dir)) && !inUse(dir), null);
const next = serve(dir);
check("…and the next start isn't held up", await next.ready && await next.count() > 30, next.out().slice(-500));
await next.kill();

// --- Locks left behind, and locks in use ---
// On for a day: a lock from before the start counts as left behind, and a build machine is only minutes old.
os.uptime = () => 24 * 60 * 60;
let d = folder();
left(d, { pid: dead });
let r = await hold(d);
check("its process is gone: taken over at once", r.by === null && r.ms < 1_000 && !fs.existsSync(lock(d)), r);
left(d, {});
r = await hold(d);
check("its process runs and was active just now: in use", r.by === `pid ${process.pid}, ${os.hostname()}` && fs.existsSync(lock(d)), r);
left(d, {}, 30_000);
os.uptime = () => 5;
r = await hold(d);
os.uptime = () => 24 * 60 * 60;
check("the computer was started since: the number belongs to another program now", r.by === null && r.ms < 1_000, r);
left(d, {}, 60 * 60_000);
r = await hold(d);
check("silent for an hour, and no app answers: taken over", r.by === null && r.ms < 1_000, r);
const app = net.createServer();
await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
fs.writeFileSync(path.join(d, "server.json"), JSON.stringify({ port: (app.address() as net.AddressInfo).port, pid: process.pid }));
left(d, {}, 60 * 60_000);
r = await hold(d);
check("silent for an hour, but the app answers (the computer slept): in use", r.by !== null, r);
app.close();
fs.rmSync(path.join(d, "server.json"));
left(d, {}, 5 * 60_000);
r = await hold(d, { beatMs: 100 });
check("silent for a few minutes: watched, then taken over", r.by === null && r.ms > 150, r);
fs.writeFileSync(lock(d), "");
r = await hold(d);
check("a lock cut off by a full disk doesn't count", r.by === null, r);

d = folder();
left(d, { host: "OTHER-PC", pid: dead });
r = await hold(d);
check("another computer with the same shared folder: in use", r.by === `pid ${dead}, OTHER-PC`, r);
left(d, { host: "OTHER-PC", pid: dead }, 60 * 60_000);
const beat = setTimeout(() => fs.utimesSync(lock(d), new Date(0), new Date(0)), 100);
r = await hold(d, { beatMs: 200 });
clearTimeout(beat);
check("…also when its clock is wrong, as long as it goes on", r.by !== null, r);
left(d, { host: "OTHER-PC", pid: dead }, 60 * 60_000);
r = await hold(d, { beatMs: 100 });
check("…and taken over when it is silent", r.by === null, r);

// --- Several at the same moment after a crash: only one gets it ---
const rounds: string[] = [];
for (let i = 0; i < 4; i++) {
  d = folder();
  left(d, { pid: dead });
  const out = await Promise.all(Array.from({ length: 5 }, () => new Promise<string>((ok) => {
    const c = spawn(process.execPath, [process.argv[1], "child", d], { stdio: ["ignore", "pipe", "ignore"] });
    let text = "";
    c.stdout.on("data", (x) => { text += x; });
    c.on("close", () => ok(text.trim()));
  })));
  rounds.push(out.sort().join());
}
check("five starts at the same moment: exactly one goes on", rounds.every((x) => x === "holds,refused,refused,refused,refused"), rounds);

// --- Losing the folder ---
d = folder();
let lost = 0;
const mine = await holdFolder(d, { log: quiet, beatMs: 50, onLost: () => { lost += 1; } });
await wait(200);
check("a lock that is held is touched", Date.now() - fs.statSync(lock(d)).mtimeMs < 150 && lost === 0, null);
fs.rmSync(lock(d));
await wait(200);
check("…and put back when somebody deletes it", inUse(d) && lost === 0, null);
left(d, { host: "OTHER-PC" });
await wait(200);
if (!("by" in mine)) mine.release();
check("one that was taken over stops, once, and leaves the other's lock alone", lost === 1 && JSON.parse(fs.readFileSync(lock(d), "utf8")).id === "other", lost);

// --- The MCP bridge ---
d = folder();
left(d, {});
let launches = 0;
let server: http.Server;
/** Stands in for the app: the two files the bridge looks for, and an answer. */
const appStarts = async () => {
  server = http.createServer((_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(`{"tools":[]}`); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  fs.writeFileSync(path.join(d, "token"), "t");
  fs.writeFileSync(path.join(d, "server.json"), JSON.stringify({ port: (server.address() as net.AddressInfo).port, pid: process.pid }));
};
const appEnds = () => { server.close(); server.closeAllConnections(); };
const call = createBridgeClient({ appDir: () => d, version: "test", startTimeout: 5_000, launch: () => { launches += 1; void appStarts(); } });
setTimeout(appStarts, 700);
const answer = await call({ action: "tools" }).catch((e: Error) => e.message);
check("the bridge waits for an app that is starting, and doesn't start a second one", typeof answer === "object" && launches === 0, [answer, launches]);
const old = d;
d = folder();
for (const f of ["token", "server.json"]) fs.copyFileSync(path.join(old, f), path.join(d, f));
fs.rmSync(old, { recursive: true });
check("…and finds the app after the data was moved", typeof await call({ action: "tools" }).catch((e: Error) => e.message) === "object" && launches === 0, launches);
for (const n of [1, 2]) {
  appEnds();
  check(`the app was closed ${n === 1 ? "" : "once more "}while the AI app stays open: the bridge starts it again`, typeof await call({ action: "tools" }).catch((e: Error) => e.message) === "object" && launches === n, launches);
}
appEnds();

done();
