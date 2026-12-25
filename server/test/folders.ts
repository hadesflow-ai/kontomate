/** Throwaway app folders in the system's temp folder. Tests never touch a real data folder. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyTree } from "../files";

export const root = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-test-"));
export const staticDir = path.join(root, "dist");
fs.mkdirSync(staticDir);
fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html>");
process.on("exit", () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a file still open on Windows: the system cleans its temp folder */ } });

/** A folder with a ready database in it (the demo data), copied from the one the test run made. */
export function appFolder(name: string): string {
  const template = process.env.KONTOMATE_TEST_TEMPLATE;
  if (!template || !fs.existsSync(template)) throw new Error("run this through npm run test:server");
  const dir = path.join(root, name);
  copyTree(template, dir);
  return dir;
}

/** The built `npm run serve` server or MCP bridge, for tests that need a second process. */
export const bin = (name: "serve" | "mcp") => path.join(process.env.KONTOMATE_TEST_BIN ?? "", `${name}.mjs`);

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until a condition holds; false after the time limit. */
export async function until(ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (await ok()) return true;
  return false;
}
