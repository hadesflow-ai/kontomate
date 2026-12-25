/**
 * Killed in the middle of a restore or of the very first start, with the real database in its own process
 * (`npm run serve`): the next start works and has the data. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { listCopies } from "../backup";
import { check, done } from "./harness";
import { appFolder, root, serve, until, wait } from "./folders";

const newest = (dir: string) => listCopies(path.join(dir, "backups")).find((c) => c.kind === "daily")!.name;

async function killedRestore(ms: number) {
  const dir = appFolder(`killed-${ms}`);
  let s = serve(dir);
  await s.ready;
  const had = await s.count();
  await s.api("backup", { action: "now" });
  await s.kill();
  s = serve(dir, "--restore", newest(dir));
  await until(() => fs.existsSync(path.join(dir, "data.restoring")), 20_000);
  await wait(ms);
  await s.kill();
  const cut = fs.existsSync(path.join(dir, "restore.json"));
  s = serve(dir);
  check(`killed ${ms} ms into a restore (${cut ? "not finished" : "already done"}), the next start has the data`, await s.ready && await s.count() === had && !fs.existsSync(path.join(dir, "restore.json")), s.out().slice(-900));
  await s.kill();
}

/** Making the database takes a few seconds; closed in the middle, it would never open again. */
async function killedFirstStart(ms: number) {
  const dir = path.join(root, `first-${ms}`);
  let s = serve(dir);
  await until(() => fs.existsSync(path.join(dir, "data")) && fs.readdirSync(path.join(dir, "data")).length > 0, 20_000);
  await wait(ms);
  await s.kill();
  const half = !fs.existsSync(path.join(dir, "version"));
  s = serve(dir);
  check(`the very first start, killed after ${ms} ms (${half ? "half made" : "done"}): the next one works`, await s.ready && await s.count() === 0, s.out().slice(-900));
  await s.kill();
}

await Promise.all([
  killedRestore(200),
  (async () => { await killedFirstStart(600); await killedRestore(1200); })(),
]);
done();
