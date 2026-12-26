/**
 * Damaged files with the real database, each start in its own process (`npm run serve`): the user always gets a way
 * back to their data. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { listCopies } from "../backup";
import { copyTree, treeSize } from "../files";
import { check, done } from "./harness";
import { appFolder, serve } from "./folders";

const damage = (dir: string) => fs.writeFileSync(path.join(dir, "data", "global", "pg_control"), Buffer.alloc(8192));
const newest = (dir: string) => listCopies(path.join(dir, "backups")).find((c) => c.kind === "daily")!.name;
const starting = (dir: string, start: string) => fs.readdirSync(path.join(dir, "backups")).filter((n) => n.startsWith(start));

async function damaged() {
  const dir = appFolder("damaged");
  let s = serve(dir);
  check("the folder opens at first", await s.ready, s.out());
  const had = await s.count();
  await s.api("finance", { method: "settings.set", params: { key: "language", value: "bg" } });
  await s.api("backup", { action: "now" });
  await s.kill();
  damage(dir);
  fs.writeFileSync(path.join(dir, "version"), "0.1.0"); // and an upgrade on top

  s = serve(dir);
  check("damaged files end the start with a message in the app's language", !(await s.ready) && await s.exit === 1 && s.out().includes("KontoMate не може да отвори данните ви"), s.out().slice(-900));
  check("…that names the backup and how to start without data", s.out().includes(`--restore ${newest(dir)}`) && s.out().includes("--new"), s.out().slice(-900));
  check("…and no copy of the damage is made before the upgrade", starting(dir, "pre-upgrade-0.1.0").length === 0, starting(dir, "pre-upgrade-"));
  s = serve(dir, "--restore", newest(dir));
  check("--restore brings the data back", await s.ready && had > 30 && await s.count() === had, s.out().slice(-900));
  await s.kill();
  const kept = starting(dir, "unreadable-");
  check("…and keeps the damaged files", kept.length === 1 && treeSize(path.join(dir, "backups", kept[0])) > 10_000_000, kept);
}

/** Version 0.1 deleted its note first: killed in a restore, it left half a data folder and the old one in backups/. */
async function halfRestoredBy01() {
  const dir = appFolder("half");
  fs.mkdirSync(path.join(dir, "backups"));
  const aside = "before-restore-20261224-080000";
  copyTree(path.join(dir, "data"), path.join(dir, "backups", aside));
  for (const n of ["base", "global", "pg_wal", "pg_xact"]) fs.rmSync(path.join(dir, "data", n), { recursive: true });
  let s = serve(dir);
  check("data half-restored by version 0.1: the folder from before is offered", !(await s.ready) && s.out().includes(`--restore ${aside}`), s.out().slice(-900));
  s = serve(dir, "--restore", "latest");
  check("…and comes back", await s.ready && await s.count() > 30, s.out().slice(-900));
  await s.kill();
}

await Promise.all([damaged(), halfRestoredBy01()]);
done();
