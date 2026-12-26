/**
 * Someone goes back to version 0.1.2 for a while (its own SQL, from the git tag) and updates again: what was done there
 * counts, no payment is stored twice, and what only this version knows is still there. Without the tag (a shallow
 * checkout) there is nothing to test. Run: npm run test:server
 */
import { PGlite } from "@electric-sql/pglite";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { SCHEMA } from "../app";
import { openDb, type Db } from "../db";
import { DiskFiles } from "../storage";
import { check, done } from "./harness";
import { root } from "./folders";

const from = (file: string) => { try { return execFileSync("git", ["show", `v0.1.2:db/${file}.sql`], { maxBuffer: 1e8, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
const oldSql = ["base-schema", "kontomate-schema", "kontomate-api"].map(from);
if (oldSql.some((sql) => !sql)) { console.log("skipped: the tag v0.1.2 isn't here"); process.exit(0); }

// Noon on 20 December: the same day in UTC, in which 0.1.2 counts, and here.
const real = Date.now.bind(Date), shift = Date.parse("2026-12-20T12:00:00Z") - real();
Date.now = () => real() + shift;

type Row = Record<string, unknown>;
type Version = Pick<Db, "finance" | "internal" | "close">;
const same = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

/** 0.1.2 on the same folder: its files at every start, no marks. */
async function openOld(dataDir: string): Promise<Version & { backup: () => Promise<Blob> }> {
  const pg = new PGlite({ dataDir });
  for (const sql of oldSql) await pg.exec(sql);
  await pg.exec("SET ROLE kontomate_app; SELECT set_config('app.user_id', '1', false);");
  const call = (f: string) => async (method: string, params: Row = {}) => (await pg.query<{ r: unknown }>(`SELECT api.${f}($1, $2::jsonb, 1) AS r`, [method, JSON.stringify(params)])).rows[0].r;
  return { finance: call("finance"), internal: call("internal"), close: () => pg.close(), backup: () => pg.dumpDataDir("gzip") };
}
const folder = (name: string) => {
  const dataDir = path.join(root, name);
  return { now: (backup?: Blob) => openDb({ dataDir, files: (d) => new DiskFiles(d), loadDataDir: backup, schema: SCHEMA }), old: () => openOld(dataDir) };
};
const accounts = async (db: Version) => ((await db.finance("accounts.list")) as { items: Row[] }).items;
const cash = async (db: Version) => (await accounts(db)).find((a) => a.provider === "manual" && a.kind === "manual")!;
const balance = async (db: Version, id: unknown) => { const b = (await accounts(db)).find((a) => a.id === id)?.balance; return b == null ? null : Number(b); };
const spend = (db: Version, amount: number, description: string) => db.finance("transactions.add", { amount, description, booked_at: "2026-12-20" });

// What the bank lists, as each version stores it: 0.1.2 under the bank's own ids, this version under its own.
type Pay = [id: string, day: string, amount: number, text: string, unknown?: boolean];
const batch = (list: Pay[], now: boolean) => ({
  provider: "enable_banking", connection: { external_id: "s1", name: "DSK", institution: "DSK", country: "BG", consent_expires_at: "2027-03-01T00:00:00Z" },
  accounts: [{
    external_id: "u1", name: "Current", kind: "bank", currency: "EUR", iban: "BG…5501", balance: { amount: 1000, currency: "EUR" }, ...(now ? { sync_version: 2, complete_from: "2026-09-22" } : {}),
    transactions: list.map(([id, booked_at, amount, description, unknown]) => ({ booked_at, amount, currency: "EUR", description, is_pending: false, ...(now ? { external_id: `e-${id}`, old_ids: [id], direction_known: !unknown } : { external_id: id }) })),
  }],
});
const PAYS: Pay[] = [["r1", "2026-12-02", -45.2, "LIDL"], ["r2", "2026-12-05", -20, "SHELL"], ["r3", "2026-12-10", 2000, "SALARY"], ["r4", "2026-12-10", -5, "COFFEE"],
  ["r5", "2026-12-10", -5, "COFFEE"], ["r6", "2026-12-12", -9.99, "GYM"], ["r7", "2026-12-14", 40, "ANA ILIEVA", true], ["r8", "2026-12-16", -60, "RESTAURANT"]];
const LATER: Pay = ["r9", "2026-12-19", -7, "BAKERY"];
/** Listed late, without a direction, and much like the coffees that 0.1.2 stores once more: its own payment all the same. */
const LATE: Pay = ["r10", "2026-12-11", 5, "COFFEE", true];

{
  const { now, old } = folder("back-bank");
  let db = await now();
  await db.internal("sync.store", batch(PAYS, true));
  const own = (await cash(db)).id, bank = (await accounts(db)).find((a) => a.provider === "enable_banking")!.id;
  const list = async () => ((await db.finance("transactions.list", { from: "2026-12-01", to: "2026-12-31", account_id: bank })) as { items: Row[] }).items;
  const id = async (text: string) => (await list()).find((t) => t.description === text)!.id;
  await db.finance("settings.set", { key: "own_names", value: ["Ana Ilieva"] });
  await db.finance("transactions.delete", { id: await id("GYM") });
  await db.finance("transactions.update", { id: await id("ANA ILIEVA"), amount: 40 }); // the answer: money in
  await db.finance("transactions.update", { id: await id("RESTAURANT"), description: "Dinner, my half", amount: -30, note: "with Ana" });
  await db.finance("accounts.set_balance", { id: own, amount: 500 });
  await spend(db, -10, "Market");
  const statement = (await db.finance("transactions.import", { new_account: { bank: "UBB", name: "Statements", kind: "bank", currency: "EUR" }, files: [{ sha256: "a".repeat(64), name: "november.csv", rows: 2 }],
    rows: [{ date: "2026-11-28", amount: -12, description: "PHONE" }, { date: "2026-11-30", amount: -8, description: "TAXI" }], closing_balance: { amount: 1000, date: "2026-11-30" } })) as { account_id: number };
  same("before: cash and the statement's account", [await balance(db, own), await balance(db, statement.account_id)], [490, 1000]);
  await db.close();

  // --- Back to 0.1.2: a sync, a cash count and a payment after it, and a statement up to the 15th ---
  const v012 = await old();
  await v012.internal("sync.store", batch([...PAYS, LATER], false));
  await v012.finance("accounts.set_balance", { id: own, amount: 200 });
  await spend(v012, -5, "Newspaper");
  await v012.finance("transactions.import", { account_id: statement.account_id, files: [{ sha256: "b".repeat(64), name: "december.csv", rows: 2 }],
    rows: [{ date: "2026-12-03", amount: -100, description: "RENT PART" }, { date: "2026-12-15", amount: -50, description: "DENTIST" }], closing_balance: { amount: 850, date: "2026-12-15" } });
  await v012.close();

  // --- And up again ---
  db = await now();
  check("this version's own functions run again", await db.finance("dashboard.attention").then(() => true, () => false), "dashboard.attention fails");
  const sessions = (await db.internal("connections.bank_sessions", {})) as { items: { accounts: { needs_full_read?: boolean }[] }[] };
  same("the next sync reads everything the bank has", sessions.items.map((s) => s.accounts.map((a) => a.needs_full_read)), [[true]]);
  same("cash: the count typed in 0.1.2 and the payment after it", await balance(db, own), 195);
  same("the closing balance of a statement imported in 0.1.2", await balance(db, statement.account_id), 850);
  await spend(db, -10, "Market");
  same("the next cash payment counts from there", await balance(db, own), 185);
  await db.finance("transactions.import", { account_id: statement.account_id, files: [{ sha256: "c".repeat(64), name: "december-2.csv", rows: 2 }],
    rows: [{ date: "2026-12-15", amount: -50, description: "DENTIST" }, { date: "2026-12-15", amount: -3, description: "BUS" }, { date: "2026-12-16", amount: -10, description: "PARKING" }] });
  same("and the next statement's rows", await balance(db, statement.account_id), 840);
  await db.internal("sync.store", batch([...PAYS, LATER, LATE], true));
  const after = (await list()).map((t) => [t.booked_at, t.description, Number(t.amount)]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  same("every payment is there once: the deleted one stays deleted, the edited one keeps the edit", after, [["2026-12-02", "LIDL", -45.2], ["2026-12-05", "SHELL", -20], ["2026-12-10", "COFFEE", -5], ["2026-12-10", "COFFEE", -5],
    ["2026-12-10", "SALARY", 2000], ["2026-12-11", "COFFEE", 5], ["2026-12-14", "ANA ILIEVA", 40], ["2026-12-16", "Dinner, my half", -30], ["2026-12-19", "BAKERY", -7]]);
  same("the note is kept, and only the direction of the new payment is asked", [(await list()).find((t) => t.note)?.note, (await list()).filter((t) => t.direction_unknown).map((t) => t.booked_at)], ["with Ana", ["2026-12-11"]]);
  same("own names are kept", ((await db.finance("settings.get")) as { settings: Row }).settings.own_names, ["Ana Ilieva"]);
  await db.close();
  db = await now();
  same("the next start has nothing to put right", await db.one("SELECT min(sync_version) AS v FROM accounts WHERE id = $1", [bank]), { v: 2 });
  await db.close();
}

// No count in 0.1.2, but cash payments, which don't move its balance. Then its backup is put back in this version.
{
  const { now, old } = folder("back-cash"), restored = folder("back-restored");
  let db = await now();
  const own = (await cash(db)).id;
  await db.finance("accounts.set_balance", { id: own, amount: 500 });
  const market = (await spend(db, -10, "Market")) as { item: Row };
  await db.close();
  let v012 = await old();
  await spend(v012, -5, "Newspaper");
  await v012.finance("transactions.delete", { id: market.item.id });
  const backup = await v012.backup();
  await v012.close();
  db = await restored.now(backup);
  same("payments added and deleted in 0.1.2 count", await balance(db, own), 495);
  await db.close();

  // Everything deleted in 0.1.2, which doesn't know where this version keeps the count.
  v012 = await restored.old();
  await v012.internal("data.delete_all", { confirm: "ИЗТРИЙ" });
  await v012.close();
  db = await restored.now();
  same("a balance deleted there doesn't come back", await balance(db, own), null);
  await spend(db, -5, "Newspaper");
  same("also not with the next payment", await balance(db, own), null);
  await db.close();
}
done();
