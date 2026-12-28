#!/usr/bin/env node
// npm run test:server: bundles each server/test/*.test.ts (as the desktop build does) and runs it with Node, a few at
// a time. No network, no AI key: the AI is a scripted fake. Pass a part of a name to run only those:
// npm run test:server -- jobs
//
// bin/ holds the real `npm run serve` server and MCP bridge, for tests that need a second process, and template/ an
// app folder with demo data that tests copy (server/test/folders.ts), which is much faster than making a new database.
import { build } from "esbuild";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "server", "test");
const outdir = path.join(root, "node_modules", ".cache", "kontomate-tests");
const only = process.argv.slice(2);
const tests = fs.readdirSync(src).filter((f) => f.endsWith(".test.ts") && (!only.length || only.some((part) => f.includes(part))));

const common = {
  bundle: true, platform: "node", format: "esm", target: "node20", outExtension: { ".js": ".mjs" },
  loader: { ".sql": "text" }, external: ["electron", "electron-updater", "@electric-sql/pglite"], logLevel: "error",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
const entries = (dir, files) => Object.fromEntries(files.map((f) => [path.basename(f, ".ts"), path.join(dir, f)]));
await build({ ...common, entryPoints: entries(src, [...tests, "template.ts"]), outdir });
await build({ ...common, entryPoints: { serve: path.join(root, "server", "standalone.ts"), mcp: path.join(root, "server", "mcp", "cli.ts") }, outdir: path.join(outdir, "bin") });
fs.mkdirSync(path.join(outdir, "dist"), { recursive: true });
fs.writeFileSync(path.join(outdir, "dist", "index.html"), "<!doctype html>");

const template = path.join(outdir, "template");
const env = { ...process.env, KONTOMATE_TEST_TEMPLATE: template, KONTOMATE_TEST_BIN: path.join(outdir, "bin") };
const run = (file, args = []) => new Promise((resolve) => {
  const t0 = Date.now();
  const child = spawn(process.execPath, [file, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.on("close", (code) => resolve({ ok: code === 0, out: out.trim(), seconds: ((Date.now() - t0) / 1000).toFixed(0) }));
});

if (tests.some((t) => fs.readFileSync(path.join(src, t), "utf8").includes('"./folders"'))) {
  fs.rmSync(template, { recursive: true, force: true });
  const made = await run(path.join(outdir, "template.mjs"), [template]);
  if (!made.ok) { console.log(made.out); process.exit(1); }
}

let failed = 0;
const queue = [...tests];
const workers = Math.min(4, Math.max(1, os.availableParallelism() - 1), tests.length);
await Promise.all(Array.from({ length: workers }, async () => {
  while (queue.length) {
    const t = queue.shift();
    const r = await run(path.join(outdir, t.replace(/\.ts$/, ".mjs")));
    if (!r.ok) failed += 1;
    console.log(`\n# ${t} (${r.seconds} s)\n${r.ok && !process.env.VERBOSE ? r.out.split("\n").pop() : r.out}`);
  }
}));
console.log(failed ? `\n${failed} of ${tests.length} test files FAILED` : `\nALL OK (${tests.length} test files)`);
process.exit(failed || !tests.length ? 1 : 0);
