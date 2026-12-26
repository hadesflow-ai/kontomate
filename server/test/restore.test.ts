/**
 * Putting a backup back, killed after every single step on the disk, and the checks a file has to pass. The database
 * is a stand-in here, so a hundred restores take seconds; recovery.test.ts does it with the real one.
 * Run: npm run test:server
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { listCopies } from "../backup";
import { copyTree } from "../files";
import { applyPendingRestore, checkCopy, isNewer, requestEmptyStart, requestRestore } from "../restore";
import { check, done } from "./harness";

const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };

/** A stand-in for the database: PG_VERSION, and a file that says whose data it is. */
async function open(dir: string, tarball: Blob | null) {
  if (tarball) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "PG_VERSION"), "16");
    fs.writeFileSync(path.join(dir, "whose"), "from the backup");
  }
  if (read(path.join(dir, "whose")) === "broken") throw new Error("Aborted()");
}
const apply = (appDir: string) => applyPendingRestore({ appDir, version: "0.2.0", open, log: () => {} });

if (process.argv[2] === "child") {
  // Ends itself, as a power cut would, right before or after the n-th change on the disk.
  const [, , , appDir, at, when] = process.argv;
  let n = 0;
  const f = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of ["renameSync", "rmSync", "mkdirSync", "writeFileSync", "openSync", "copyFileSync"]) {
    const real = f[name];
    f[name] = (...a: unknown[]) => {
      if (name === "openSync" && a[1] === "r") return real.apply(fs, a);
      n += 1;
      if (n === Number(at) && when === "before") process.kill(process.pid, "SIGKILL");
      const r = real.apply(fs, a);
      if (n === Number(at)) process.kill(process.pid, "SIGKILL");
      return r;
    };
  }
  await apply(appDir);
  process.exit(7); // not reached the n-th change: all of them are tested
}

const { root } = await import("./folders");

/** A gzipped tar the way PGlite writes one. */
function tarball(files: Record<string, string>): Buffer {
  const parts = Object.entries(files).flatMap(([name, text]) => {
    const h = Buffer.alloc(512);
    h.write(`/${name}`, 0);
    h.write(`${Buffer.byteLength(text).toString(8).padStart(11, "0")}\0`, 124);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
    body.write(text);
    return [h, body];
  });
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
let made = 0;
function folder(whose = "mine"): string {
  const dir = path.join(root, `app-${made++}`);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  fs.mkdirSync(path.join(dir, "backups"));
  fs.writeFileSync(path.join(dir, "data", "PG_VERSION"), "16");
  fs.writeFileSync(path.join(dir, "data", "whose"), whose);
  return dir;
}
const whose = (dir: string) => read(path.join(dir, "data", "whose"));
const asides = (dir: string, kind = "before-restore") => fs.readdirSync(path.join(dir, "backups")).filter((n) => n.startsWith(kind));
const backup = path.join(root, "kontomate-2026-12-20-101112.tar.gz");
fs.writeFileSync(backup, tarball({ PG_VERSION: "16", "base/1/PG_VERSION": "16", "kontomate-version": "0.1.9" }));
const copy = path.join(folder("from the backup"), "data");

// --- A whole restore ---
let dir = folder();
requestRestore(dir, backup, "0.2.0");
let r = await apply(dir);
check("the backup's data takes the place of the current one", r.restored === path.basename(backup) && whose(dir) === "from the backup", r);
check("…which is kept aside", asides(dir).length === 1 && read(path.join(dir, "backups", asides(dir)[0], "whose")) === "mine", asides(dir));
check("…with nothing left of the work", !fs.existsSync(path.join(dir, "restore.json")) && !fs.existsSync(path.join(dir, "data.restoring")), fs.readdirSync(dir));

// --- Killed after every step ---
for (const [name, source] of [["a backup", backup], ["a copy of the folder", copy]] as const) {
  const wrong: unknown[] = [];
  let steps = 0;
  for (let at = 1; at < 200; at++) {
    const results = (["before", "after"] as const).map((when) => {
      const d = folder();
      requestRestore(d, source, "0.2.0");
      const child = spawnSync(process.execPath, [process.argv[1], "child", d, String(at), when]);
      return { d, when, end: child.status };
    });
    if (results.every((x) => x.end === 7)) break;
    steps = at;
    for (const { d, when } of results) {
      const old = [path.join(d, "data"), ...asides(d).map((n) => path.join(d, "backups", n))].some((p) => read(path.join(p, "whose")) === "mine" && read(path.join(p, "PG_VERSION")) === "16");
      const finished = await apply(d);
      if (!old || whose(d) !== "from the backup" || asides(d).length !== 1 || fs.existsSync(path.join(d, "restore.json"))) wrong.push({ at, when, old, finished, whose: whose(d), asides: asides(d) });
    }
  }
  check(`${name}: killed before or after any of its ${steps} steps, the next start finishes it and the old data was never gone`, steps > 8 && wrong.length === 0, wrong.slice(0, 5));
}

// --- What can't be put back leaves the data alone ---
dir = folder();
const broken = path.join(folder("broken"), "data");
requestRestore(dir, broken, "0.2.0");
r = await apply(dir);
check("a copy that doesn't open changes nothing", r.failed === "restore_failed" && r.file === "data" && whose(dir) === "mine" && asides(dir).length === 0 && !fs.existsSync(path.join(dir, "restore.json")), r);
fs.writeFileSync(path.join(dir, "restore.json"), JSON.stringify({ file: backup, tries: 3 }));
r = await apply(dir);
check("a copy that ended the app three times is given up", r.failed === "restore_failed" && whose(dir) === "mine", r);
fs.writeFileSync(path.join(dir, "restore.json"), JSON.stringify({ file: path.join(root, "gone.tar.gz") }));
r = await apply(dir);
check("a backup that has gone in the meantime is reported", r.failed === "restore_file_missing" && whose(dir) === "mine", r);
fs.writeFileSync(path.join(dir, "restore.json"), "{ cut off");
r = await apply(dir);
check("a broken note is dropped", !!r.failed && whose(dir) === "mine" && !fs.existsSync(path.join(dir, "restore.json")), r);

// --- The checks before anything happens ---
const code = (fn: () => unknown) => { try { fn(); return "ok"; } catch (e) { return (e as Error).message; } };
const file = (name: string, content: Buffer | string) => { const p = path.join(root, name); fs.writeFileSync(p, content); return p; };
check("a text file is refused", code(() => checkCopy(file("a.txt", "hello"), "0.2.0")) === "restore_invalid_file", null);
check("a gzip file without a database is refused", code(() => checkCopy(file("b.tar.gz", tarball({ "readme.txt": "x" })), "0.2.0")) === "restore_invalid_file", null);
check("a folder without a database too", code(() => checkCopy(root, "0.2.0")) === "restore_invalid_file", null);
check("a backup without a version (0.1) is fine", code(() => checkCopy(file("c.tar.gz", tarball({ PG_VERSION: "16" })), "0.2.0")) === "ok", null);
const newer = file("d.tar.gz", tarball({ PG_VERSION: "16", "kontomate-version": "0.10.0" }));
check("a backup from a newer version is refused, with its number", code(() => checkCopy(newer, "0.9.3")) === "restore_newer_version:0.10.0", code(() => checkCopy(newer, "0.9.3")));
check("…and refused again at the start", (() => { fs.writeFileSync(path.join(dir, "restore.json"), JSON.stringify({ file: newer })); return true; })()
  && (await apply(dir)).failed === "restore_newer_version:0.10.0" && whose(dir) === "mine", null);
check("versions compare by number; a development build has none", isNewer("0.10.0", "0.9.9") && !isNewer("0.2.0", "0.2.0") && !isNewer("1.0.0", "dev") && !isNewer("", "0.2.0"), null);
const big = path.join(root, "big.tar.gz");
fs.closeSync(fs.openSync(big, "w"));
fs.truncateSync(big, 501 * 1024 ** 2);
check("a file far too big for a backup is refused unread", code(() => checkCopy(big, "0.2.0")) === "restore_too_big", null);
check("…and one that unpacks to far too much", code(() => checkCopy(file("e.tar.gz", tarball({ PG_VERSION: "0".repeat(100_000) })), "0.2.0", 50_000)) === "restore_too_big", null);
const real = fs.statfsSync;
fs.statfsSync = (() => ({ bavail: 10, bsize: 4096 })) as unknown as typeof fs.statfsSync;
check("without room for the data nothing is started", code(() => requestRestore(dir, backup, "0.2.0")) === "restore_no_space", null);
fs.statfsSync = real;

// --- Without data, and which copies are offered ---
dir = folder("broken");
requestEmptyStart(dir);
r = await apply(dir);
check("starting without data keeps the damaged files", r.empty === true && !fs.existsSync(path.join(dir, "data")) && asides(dir, "unreadable-").length === 1, r);
fs.copyFileSync(backup, path.join(dir, "backups", path.basename(backup)));
fs.utimesSync(path.join(dir, "backups", path.basename(backup)), new Date(2026, 11, 20, 10, 11), new Date(2026, 11, 20, 10, 11));
for (const n of ["pre-upgrade-0.1.2-20261222-080000", "before-restore-20261223-080000"]) copyTree(copy, path.join(dir, "backups", n));
fs.mkdirSync(path.join(dir, "backups", "before-restore-20261224-080000"));
const offered = listCopies(path.join(dir, "backups"));
check("copies are offered newest first, damaged and empty ones not", offered.map((c) => `${c.kind}${c.version ?? ""}`).join() === "restore,update0.1.2,daily", offered);

done();
