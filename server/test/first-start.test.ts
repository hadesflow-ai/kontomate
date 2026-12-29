/**
 * The very first start with `--data=<folder>`, and two backups in the same second.
 * Run: npm run test:server -- first-start
 */
import fs from "node:fs";
import path from "node:path";
import { SCHEMA } from "../app";
import { backupNow, listBackups } from "../backup";
import { openDb, type Db } from "../db";
import { DiskFiles } from "../storage";
import { root } from "./folders";
import { check, done } from "./harness";

/** A new database on disk, while this process has the given first argument. */
async function firstStart(name: string, argument: string): Promise<Db | Error> {
  const argv = process.argv;
  process.argv = [argv[0], argument];
  try { return await openDb({ dataDir: path.join(root, name), files: (d) => new DiskFiles(d), schema: SCHEMA }).catch((e) => e as Error); } finally { process.argv = argv; }
}

// The database engine takes that argument as its own name; a "=" in it made it read the wrong memory, depending on the
// length (each of these failed).
const opened: Db[] = [];
for (const [i, argument] of ["--data=/tmp/kontomate-start-Rzfbfb/data", "--data=/tmp/kontomate", "/data="].entries()) {
  const db = await firstStart(`first-${i}`, argument);
  check(`a new database can be made after a start with ${argument}`, !(db instanceof Error), db instanceof Error ? db.message : "");
  if (!(db instanceof Error)) opened.push(db);
}

const db = opened[0];
const RealDate = Date, now = new RealDate(2026, 11, 29, 23, 59, 59);
globalThis.Date = class extends RealDate { constructor(...a: unknown[]) { super(...(a.length ? a : [now]) as [Date]); } } as DateConstructor;
const dir = path.join(root, "backups"), files = [await backupNow(db, dir), await backupNow(db, dir), await backupNow(db, dir)];
globalThis.Date = RealDate;
check("three backups in one second are three files", new Set(files).size === 3 && files.every((f) => fs.statSync(f).size > 1000) && listBackups(dir).length === 3, files);
check("the first one has the time it was made", path.basename(files[0]) === "kontomate-2026-12-29-235959.tar.gz", files[0]);
for (const d of [...new Set([...opened, db])]) await d.close();
done();
