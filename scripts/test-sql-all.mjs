// npm run test:sql: scripts/test-sql.mjs and every scripts/sql-tests/*.test.mjs, each in its own process with its
// own in-memory database, a few at a time. Pass a part of a name to run only those: npm run test:sql -- totals
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const only = process.argv.slice(2);
const files = [
  path.join(dir, "test-sql.mjs"),
  ...fs.readdirSync(path.join(dir, "sql-tests")).filter((f) => f.endsWith(".test.mjs")).map((f) => path.join(dir, "sql-tests", f)),
].filter((f) => !only.length || only.some((part) => path.basename(f).includes(part)));

let failed = 0;
const queue = [...files];
const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.on("close", (code) => {
    if (code !== 0) failed += 1;
    // The long script prints every step: on success its last line is enough.
    const text = code === 0 && !process.env.VERBOSE ? out.trim().split("\n").pop() : out.trim();
    console.log(`# ${path.basename(file)}\n${text}`);
    resolve();
  });
});
const workers = Math.min(4, Math.max(1, os.availableParallelism() - 1), files.length);
await Promise.all(Array.from({ length: workers }, async () => { while (queue.length) await run(queue.shift()); }));
console.log(failed ? `\n${failed} of ${files.length} test files FAILED` : `\nALL OK (${files.length} test files)`);
process.exit(failed || !files.length ? 1 : 0);
