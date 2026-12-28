#!/usr/bin/env node
// npm run test:ui: the pages, components and helpers without a browser. Bundles each *.test.ts(x) in src/test (menu,
// charts, colours, dialogs, forms) and src/lib/test (typed numbers, money formats, spreadsheets) and runs them with
// Node, a few at a time. Pass a part of a name to run only those: npm run test:ui -- contrast
import { build } from "esbuild";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "src");
const outdir = path.join(root, "node_modules", ".cache", "kontomate-ui-tests");
const only = process.argv.slice(2);
const tests = ["test", "lib/test"].flatMap((dir) => fs.readdirSync(path.join(src, dir))
  .filter((f) => /\.test\.tsx?$/.test(f) && (!only.length || only.some((part) => f.includes(part)))).map((f) => `${dir}/${f}`));

await build({
  entryPoints: tests.map((f) => path.join(src, f)), outbase: src, outdir, outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", format: "esm", target: "node22", jsx: "automatic", logLevel: "error",
  // Vite's compile-time constants (vite.config.ts).
  define: { __DEMO__: "false", __BUILD_ID__: '"010120270000"', __APP_VERSION__: '"0.0.0"', "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.on("close", (code) => resolve({ ok: code === 0, out: out.trim() }));
});

let failed = 0;
const waiting = [...tests];
await Promise.all([1, 2, 3, 4].map(async () => {
  for (let t = waiting.shift(); t; t = waiting.shift()) {
    const r = await run(path.join(outdir, t.replace(/\.tsx?$/, ".mjs")));
    if (!r.ok) failed += 1;
    console.log(`\n# ${t}\n${r.ok && !process.env.VERBOSE ? r.out.split("\n").pop() : r.out}`);
  }
}));
console.log(failed ? `\n${failed} of ${tests.length} test files FAILED` : `\nALL OK (${tests.length} test files)`);
process.exit(failed || !tests.length ? 1 : 0);
