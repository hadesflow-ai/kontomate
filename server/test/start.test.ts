/**
 * Starts that must stop and ask instead of making a new, empty account, and an upgrade that fails: nothing the user
 * has may change. Run: npm run test:server
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { SCHEMA, startApp, usualPort } from "../app";
import { hasData, pointTo, resolveAppDir } from "../datadir";
import { openDb, OpenError } from "../db";
import { explain, startLanguage, StartError } from "../recovery";
import { LANGS, START_TEXTS } from "../start-texts";
import { DiskFiles } from "../storage";
import { check, done } from "./harness";
import { appFolder, root, staticDir } from "./folders";

const lines: string[] = [];
const start = (appDir: string, more: Partial<Parameters<typeof startApp>[0]> = {}) => startApp({ appDir, staticDir, version: "test", log: (m) => { lines.push(m); }, ...more });
const problem = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof StartError ? e : Object.assign(new StartError("other", { folder: "" }), { cause: e })));
const count = async (app: Awaited<ReturnType<typeof startApp>>) => (await app.db.one<{ n: number }>("SELECT count(*)::int AS n FROM transactions"))!.n;

// --- Data that isn't where it should be ---
const base = path.join(root, "base");
fs.mkdirSync(base);
const disk = path.join(root, "disk");
pointTo(base, disk);
let e = await problem(start(resolveAppDir(base), { baseDir: base }));
check("a moved folder that isn't connected is reported, not replaced", e?.problem === "missing" && e.info.folder === disk && !fs.existsSync(disk), e?.message);
fs.mkdirSync(disk);
e = await problem(start(disk, { baseDir: base }));
check("…nor when only its empty place is there", e?.problem === "missing" && !hasData(disk), e?.message);
fs.writeFileSync(path.join(base, "location.json"), "{ cut");
e = await problem(start(resolveAppDir(base), { baseDir: base }));
check("a pointer that can't be read stops the start too", e?.problem === "missing" && e.info.folder === "" && explain(e, "en").text === START_TEXTS.en.missing_unknown && !hasData(base), e?.message);

const dir = appFolder("app");
fs.renameSync(path.join(dir, "data"), path.join(root, "taken away"));
e = await problem(start(dir));
check("a data folder that was taken away is reported", e?.problem === "missing" && !fs.existsSync(path.join(dir, "data")), e?.message);
let app = await start(dir, { allowEmpty: true });
check("starting without data makes a new, empty account", await count(app) === 0, null);
await app.db.finance("settings.set", { key: "language", value: "de" });
await app.close();
check("the app's language is kept for bad days", fs.readFileSync(path.join(dir, "language"), "utf8") === "de" && startLanguage([dir]) === "de", null);
check("…with the computer's, then English, before it is known", startLanguage([root], "pl-PL") === "pl" && startLanguage([root], "ja-JP") === "en", null);

// --- A port that is taken: the database and everything else is closed again ---
const taken = net.createServer();
await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
const port = (taken.address() as net.AddressInfo).port;
e = await problem(start(dir, { port }));
check("a taken port is named", e?.problem === "port_in_use" && explain(e, "en").title.includes(String(port)), e?.message);
taken.close();
app = await start(dir);
check("…and the folder opens again in the same process", await count(app) === 0 && fs.existsSync(path.join(dir, "server.json")), null);
await app.close();

// --- An upgrade whose SQL fails ---
const old = appFolder("upgrade");
const files = (d: string) => new DiskFiles(d);
const data = path.join(old, "data");
const failing = [...SCHEMA, "CREATE TABLE half_done (id int); UPDATE transactions SET amount = 0;", "SELECT * FROM no_such_table"];
const failed = await openDb({ dataDir: data, files, schema: failing }).then(() => null, (x: unknown) => x);
check("a failed upgrade is told apart from damaged files", failed instanceof OpenError && failed.stage === "schema", String(failed));
const db = await openDb({ dataDir: data, files, schema: SCHEMA });
const state = await db.one<{ half: boolean; zero: number; n: number }>("SELECT to_regclass('half_done') IS NOT NULL AS half, count(*) FILTER (WHERE amount = 0)::int AS zero, count(*)::int AS n FROM transactions");
check("…and leaves the data exactly as it was", state?.half === false && state.zero === 0 && state.n > 30, state);
await db.close();

// Its start is tried again and again: the copy from before the upgrade is made once and stays.
fs.writeFileSync(path.join(old, "version"), "0.1.0");
const rename = fs.renameSync;
const copies = () => fs.readdirSync(path.join(old, "backups")).filter((n) => n.startsWith("pre-upgrade-0.1.0-"));
for (let i = 0; i < 3; i++) {
  // Fails right after the copy: the version file can't be written.
  fs.renameSync = ((a: string, b: string) => { if (b === path.join(old, "version")) throw new Error("not now"); return rename(a, b); }) as typeof fs.renameSync;
  e = await problem(start(old, { version: "0.2.0" }));
  fs.renameSync = rename;
  check(`failed start ${i + 1} after an upgrade: one copy of the data from before`, e?.problem === "other" && copies().length === 1, [e?.problem, copies()]);
}
app = await start(old, { version: "0.2.0" });
check("the upgrade that works keeps that copy", await count(app) > 30 && copies().length === 1 && !fs.existsSync(path.join(old, "upgrade.json")), copies());
await app.close();

// --- The texts ---
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
const wrong = LANGS.flatMap((l) => (Object.keys(START_TEXTS.en) as (keyof typeof START_TEXTS.en)[]).filter((k) => !START_TEXTS[l][k] || holes(START_TEXTS[l][k]) !== holes(START_TEXTS.en[k])).map((k) => `${l}.${k}`));
check("every text is there in every language, with the same placeholders", wrong.length === 0, wrong);

// --- The same address at every start: the page keeps Hide amounts and the theme per address ---
const home = appFolder("same-port");
app = await start(home);
const first = app.server.port;
await app.close();
app = await start(home);
check("the next start has the same address", app.server.port === first && first >= 20_000 && first < 32_000, [first, app.server.port]);
await app.close();
const other = net.createServer();
await new Promise<void>((ok) => other.listen(first, "127.0.0.1", ok));
app = await start(home);
const second = app.server.port;
check("another program on that port: the app takes a new one…", second !== first && (await fetch(app.server.url)).status === 200, [first, second]);
await app.close();
other.close();
app = await start(home);
check("…and stays there", app.server.port === second, [second, app.server.port]);
await app.close();
app = await start(home, { port: 0 });
check("a port asked for is used as before", app.server.port !== second, app.server.port);
await app.close();
let asked = 0;
const last = await usualPort(path.join(home, "none"), async (port) => { asked += 1; if (port) throw new Error("EACCES"); return { port: 50_000 }; });
check("where the system keeps ports back, any free one does", last.port === 50_000 && asked === 4, [last, asked]);

done();
