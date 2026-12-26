#!/usr/bin/env node
// npm run test:ui-lib: the app's own helpers from src/lib without a browser: typed numbers, money formats,
// spreadsheets. Bundles each src/lib/test/*.test.ts and runs it with Node. Pass a part of a name to run only those:
// npm run test:ui-lib -- numbers
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "src", "lib", "test");
const outdir = path.join(root, "node_modules", ".cache", "kontomate-ui-tests");
const only = process.argv.slice(2);
const tests = fs.readdirSync(src).filter((f) => f.endsWith(".test.ts") && (!only.length || only.some((part) => f.includes(part))));

await build({
  entryPoints: tests.map((f) => path.join(src, f)), outdir, outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", format: "esm", target: "node20", jsx: "automatic", logLevel: "error",
  alias: { "@": path.join(root, "src") },
  define: { __DEMO__: "false", __APP_VERSION__: '"test"', __BUILD_ID__: '"test"', "import.meta.env": "{}" },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

let failed = 0;
for (const t of tests) {
  const r = spawnSync(process.execPath, [path.join(outdir, t.replace(/\.ts$/, ".mjs"))], { cwd: root, encoding: "utf8" });
  const out = `${r.stdout}${r.stderr}`.trim();
  if (r.status !== 0) failed += 1;
  console.log(`\n# ${t}\n${r.status === 0 && !process.env.VERBOSE ? out.split("\n").pop() : out}`);
}
console.log(failed ? `\n${failed} of ${tests.length} test files FAILED` : `\nALL OK (${tests.length} test files)`);
process.exit(failed || !tests.length ? 1 : 0);
