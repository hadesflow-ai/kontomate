#!/usr/bin/env node
// npm run package [-- <electron-builder args>]: builds the app, fills release/app with what the installed app needs,
// and runs electron-builder (electron-builder.config.cjs). Installers land in release/out; nothing is uploaded.
//   npm run package                                                   this computer's system
//   npm run package -- --dir && node scripts/start-packaged.mjs       only the unpacked app, started once to try it
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (cmd, args, cwd = root) => {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
// The filter does nothing, but without one Node 22 on Windows crashes when a path has letters like "ж" or "é".
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, filter: () => true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const RUNTIME = ["@electric-sql/pglite", "electron-updater"];

run("npm", ["run", "build:desktop"]);

const stage = path.join(root, "release", "app");
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const d of ["dist", "dist-electron"]) copy(path.join(root, d), path.join(stage, d));
const all = { ...pkg.dependencies, ...pkg.devDependencies };
fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({
  name: "kontomate",
  productName: "KontoMate",
  version: pkg.version,
  description: pkg.description,
  author: "HadesFlow",
  license: "MIT",
  homepage: "https://kontomate.com",
  type: pkg.type,
  main: pkg.main,
  dependencies: Object.fromEntries(RUNTIME.map((n) => [n, all[n]])),
  overrides: pkg.overrides,
}, null, 2));

// The runtime packages and all they need are copied from the installed node_modules, so the app ships the versions in
// package-lock.json, which the tests ran with. An `npm install` here would take whatever is newest on that day.
let base = root; // in a git worktree node_modules is further up
while (!fs.existsSync(path.join(base, "node_modules", RUNTIME[0]))) {
  if (base === path.dirname(base)) throw new Error("Run npm ci first");
  base = path.dirname(base);
}
const taken = new Set();
const take = (name, from) => {
  let dir = from; // Node's own search: next to the package that needs it, then further up
  while (!fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) {
    if (dir === base) throw new Error(`${name} is not installed: run npm ci`);
    dir = path.dirname(dir);
  }
  const src = path.join(dir, "node_modules", name);
  if (taken.has(src)) return;
  taken.add(src);
  const to = path.join(stage, path.relative(base, src));
  if (!fs.existsSync(to)) copy(src, to); // one inside another package came along with it
  for (const d of Object.keys(JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).dependencies ?? {})) take(d, src);
};
for (const name of RUNTIME) take(name, base);

run("npx", ["electron-builder", "--config", "electron-builder.config.cjs", "--publish", "never", ...process.argv.slice(2)]);
