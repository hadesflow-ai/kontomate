#!/usr/bin/env node
// npm run test:app: builds the app, starts it without a window (as `npm run serve` does) and clicks through it in the
// Chrome or Edge of this computer. One file per topic; every test has its own folder, server and browser window, and a
// few run at once. No internet, no AI key: the AI is a scripted fake. Pass a part of a name to run only those files:
// npm run test:app -- import
// With --shots it saves a picture of every page instead (shots.mjs).
//
// What failed is in app-test-results/: a picture, the page's console and the server's log.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { closeAll, makeTemplate, openApp, openBrowser, results, root } from "./harness.mjs";

const only = process.argv.slice(2), shots = only.includes("--shots");
const files = shots ? ["shots.mjs"] : fs.readdirSync(import.meta.dirname).filter((f) => f.endsWith(".test.mjs") && (!only.length || only.some((part) => f.includes(part))));
if (!files.length) { console.log("No test file has that name."); process.exit(1); }

const run = (command) => new Promise((resolve, reject) => {
  const child = spawn(command, { cwd: root, shell: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
  child.on("close", (code) => (code ? reject(new Error(`${command} failed\n${out}`)) : resolve()));
});

const t0 = Date.now(), seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
fs.rmSync(results, { recursive: true, force: true });
const page = run("npm run build");
await run("node scripts/build-desktop.mjs");
await Promise.all([page, makeTemplate("empty"), makeTemplate("demo"), openBrowser()]);
console.log(`ready after ${seconds(t0)}`);

const tests = [];
for (const file of files) {
  const { default: cases } = await import(pathToFileURL(path.join(import.meta.dirname, file)).href);
  for (const [name, options, steps] of cases) tests.push({ file: file.split(".")[0], name, options, steps });
}

let failed = 0;
const LIMIT_MS = 180_000;
async function runTest({ file, name, options, steps }, id) {
  const since = Date.now(), wrong = [];
  let app, timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`not done after ${LIMIT_MS / 1000} s`)), LIMIT_MS); });
  try {
    app = await openApp(`${file}-${id}`, options);
    await Promise.race([app.start().then(() => steps(app)), limit]);
  } catch (e) {
    const line = e.stack?.match(/[\w-]+\.test\.mjs:\d+/)?.[0];
    wrong.push(stripVTControlCharacters(e.message).trim(), ...(line ? [`(${line})`] : []));
  }
  clearTimeout(timer);
  if (app) wrong.push(...new Set(app.wrong().map((text) => text.split("\n")[0]))); // the rest is in the files
  if (wrong.length) {
    failed += 1;
    const to = path.join(results, `${file}-${id}`);
    await app?.evidence(to);
    console.log([`✗ ${file}: ${name} (${seconds(since)})`, ...wrong, `see ${path.relative(root, to)}`].join("\n").replaceAll("\n", "\n   "));
  } else console.log(`✓ ${file}: ${name} (${seconds(since)})`);
  await app?.close();
}

const queue = tests.map((t, i) => [t, i + 1]);
const workers = Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)), tests.length);
await Promise.all(Array.from({ length: workers }, async () => { for (let next = queue.shift(); next; next = queue.shift()) await runTest(...next); }));
await closeAll();
if (shots) console.log(`The pictures are in ${path.relative(root, path.join(results, "shots"))}.`);
console.log(failed ? `\n${failed} of ${tests.length} tests FAILED (${seconds(t0)})` : `\nALL OK (${tests.length} tests, ${seconds(t0)})`);
process.exit(failed ? 1 : 0);
