/**
 * A data folder written by version 0.1.2 (its own SQL, from the git tag) opens with nothing lost, a copy of it is kept,
 * and its backups can still be restored. Without the tag (a shallow checkout) there is nothing to test.
 * Run: npm run test:server
 */
import { PGlite } from "@electric-sql/pglite";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startApp } from "../app";
import { listCopies } from "../backup";
import { check, done } from "./harness";
import { root, staticDir } from "./folders";

const from = (file: string) => { try { return execFileSync("git", ["show", `v0.1.2:db/${file}.sql`], { maxBuffer: 1e8, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
const old = ["base-schema", "kontomate-schema", "kontomate-api"].map(from);
if (old.some((sql) => !sql)) { console.log("skipped: the tag v0.1.2 isn't here"); process.exit(0); }

const rows = "SELECT md5(string_agg(concat_ws('|', id, account_id, booked_at, amount, currency, description), ',' ORDER BY id)) AS h, count(*)::int AS n FROM transactions";
const held = "SELECT md5(string_agg(concat_ws('|', id, account_id, asset_id, quantity), ',' ORDER BY id)) AS h, count(*)::int AS n FROM holdings";

// --- As 0.1.2 did it: its files at every start, in UTC, the user after them ---
const dir = path.join(root, "from-0.1.2"), backups = path.join(dir, "backups");
fs.mkdirSync(backups, { recursive: true });
const pg = new PGlite({ dataDir: path.join(dir, "data") });
for (let start = 0; start < 3; start++) for (const sql of old) await pg.exec(sql);
await pg.query("INSERT INTO users (id, username, password_hash, role, name, salt) VALUES (1, 'me', '-', 'owner', 'Me', '-') ON CONFLICT (id) DO NOTHING");
await pg.exec("SET ROLE kontomate_app; SELECT set_config('app.user_id', '1', false);");
const call = (method: string, params: object) => pg.query("SELECT api.finance($1, $2::jsonb, 1)", [method, JSON.stringify(params)]);
await call("demo.load", {});
await call("settings.set", { key: "language", value: "bg" });
await call("transactions.add", { amount: -12.34, description: "Кафе", booked_at: "2026-12-24" });
const before = [(await pg.query(rows)).rows[0], (await pg.query(held)).rows[0]];
fs.writeFileSync(path.join(backups, "kontomate-2026-12-24-080000.tar.gz"), Buffer.from(await (await pg.dumpDataDir("gzip")).arrayBuffer()));
await call("transactions.add", { amount: -1, description: "After the backup", booked_at: "2026-12-24" });
const last = [(await pg.query(rows)).rows[0], (await pg.query(held)).rows[0]];
await pg.close();
for (const [file, text] of [["version", "0.1.2"], ["token", "t".repeat(43)], ["update.json", `{"enabled":false}`], ["jobs.json", `{"daily":"2026-12-24T09:00:00.000Z","monthly":"2026-11"}`]]) fs.writeFileSync(path.join(dir, file), text);

// --- Now this version ---
const lines: string[] = [];
const start = (more = {}) => startApp({ appDir: dir, staticDir, version: "0.2.0", log: (m) => { lines.push(m); }, ...more });
const now = async (app: Awaited<ReturnType<typeof start>>) => JSON.stringify([await app.db.one(rows), await app.db.one(held)]);
let app = await start();
check("every transaction and holding is there, unchanged", await now(app) === JSON.stringify(last), [last, await now(app)]);
const copies = listCopies(backups);
check("a copy of the data from before the update is kept, once", copies.filter((c) => c.kind === "update" && c.version === "0.1.2").length === 1, copies);
check("the switch for updates and the language are kept", fs.readFileSync(path.join(dir, "update.json"), "utf8").includes("false") && fs.readFileSync(path.join(dir, "language"), "utf8") === "bg", null);
await app.close();
app = await start();
check("the next start changes nothing more", await now(app) === JSON.stringify(last) && listCopies(backups).length === copies.length, lines.slice(-4));
await app.close();
app = await start({ restoreFrom: "kontomate-2026-12-24-080000.tar.gz" });
check("a backup made by 0.1.2 can still be restored", await now(app) === JSON.stringify(before), [before, await now(app), lines.slice(-6)]);
await app.close();
done();
