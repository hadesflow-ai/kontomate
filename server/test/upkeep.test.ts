/**
 * The folder doesn't grow with every start, an update still upgrades the data, and the housekeeping changes nothing
 * the user has while the app goes on answering. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { SCHEMA, startApp } from "../app";
import { openDb } from "../db";
import { treeSize } from "../files";
import { DiskFiles } from "../storage";
import { analyze, tidy } from "../upkeep";
import { check, done } from "./harness";
import { appFolder, staticDir, until } from "./folders";

const dir = appFolder("upkeep"), data = path.join(dir, "data");
const open = (schema = SCHEMA) => openDb({ dataDir: data, files: (d) => new DiskFiles(d), schema });
const mb = (part = "base") => treeSize(path.join(data, part)) / 1e6;
type D = Awaited<ReturnType<typeof open>>;
/** Which transaction wrote api.finance: another one after each run of the SQL files. */
const written = async (db: D) => (await db.one<{ x: string }>("SELECT xmin::text AS x FROM pg_proc WHERE proname = 'finance'"))!.x;
const contents = async (db: D) => (await db.one<{ h: string }>(`SELECT md5(string_agg(t::text, '|' ORDER BY id)) AS h FROM transactions t`))!.h;

let db = await open();
const first = await written(db), had = await contents(db);
await tidy(db);
await db.close();
const size = mb();
for (let i = 0; i < 8; i++) await (await open()).close();
db = await open();
check("starts without an update skip the SQL files", await written(db) === first, null);
check("…and eight of them don't make the folder bigger", mb() - size < 0.3, [size, mb()]);
await db.close();

// --- App updates: other SQL ---
for (let i = 0; i < 4; i++) await (await open([...SCHEMA, `-- version ${i}`])).close();
const bloated = mb();
db = await open([...SCHEMA, "CREATE OR REPLACE FUNCTION api.f_test__new(p jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT '\"new\"'::jsonb $$;"]);
check("an update runs them", await written(db) !== first && await db.finance("test.new") === "new", null);

// --- Housekeeping, with the page asking for data all the time ---
let going = true, answers = 0;
const wrong: unknown[] = [];
const page = (async () => {
  while (going) {
    const r = await db.finance("transactions.list", { from: "2000-01-01", limit: 1 }) as { total: number };
    const who = await db.one<{ u: string }>("SELECT current_user AS u");
    if (!(r.total > 30) || who?.u !== "kontomate_app") wrong.push([r.total, who]);
    answers += 1;
    await new Promise((ok) => setTimeout(ok, 5));
  }
})();
await tidy(db);
await analyze(db);
going = false;
await page;
check("the app answers during the housekeeping, always as the restricted user", answers > 20 && wrong.length === 0, [answers, wrong.slice(0, 3)]);
check("after an update the folder is as small as before", bloated - size > 3 && mb() - size < 1, { size, bloated, now: mb() });
check("…with the same data", await contents(db) === had, null);
await db.close();
const applied = async (d: D) => (await d.one<{ id: string }>("SELECT value #>> '{}' AS id FROM app_settings WHERE key = 'schema_applied'"))!.id;
db = await open([]);
const version = await applied(db);
let steps = 0;
await tidy(db, { stopped: () => ++steps > 3 });
check("closing the app stops the housekeeping after the table it is at", steps < 10, steps);
await db.close();

const failed = await open([...SCHEMA, "SELECT * FROM no_such_table"]).then(() => "", (e: Error) => e.message);
db = await open([]);
check("a failed update isn't taken for done", failed.includes("no_such_table") && await applied(db) === version, failed);
await db.close();
db = await open();
check("going back to the version before runs its SQL again", await applied(db) !== version && await contents(db) === had, null);
await db.close();

// --- Statistics after an import ---
const app = await startApp({ appDir: dir, staticDir, version: "test", log: () => {} });
const known = async () => Number((await app.db.one<{ n: number }>("SELECT reltuples::int AS n FROM pg_class WHERE oid = 'public.transactions'::regclass"))!.n);
const before = await known();
const token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
const call = async (method: string, params: Record<string, unknown>) => (await fetch(`${app.server.url}/api/finance`, {
  method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${token}` }, body: JSON.stringify({ method, params }),
})).json();
const rows = Array.from({ length: 200 }, (_, i) => ({ date: `2025-0${1 + (i % 9)}-1${i % 9}`, amount: -(i + 1), description: `Shop ${i}` }));
const imported = await call("transactions.import", { new_account: "Test bank", platform: "Test bank", currency: "EUR", rows });
await until(async () => await known() > before, 20_000);
check("after an import Postgres knows how big the table is now", await known() >= before + 200, [before, await known(), imported]);
await app.close();
done();
