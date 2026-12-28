/**
 * Files that must survive a full disk, a crash and a busy moment: the keys, the settings, the app lock. "Full" is a
 * write that fails after the file was opened, as a real one does. Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { createAiSettings } from "../ai/config";
import { createKeyStore } from "../connections/keys";
import { createLock } from "../lock";
import { copyTree, privateDir, removeParts, treeSize, writeFileSafe } from "../files";
import { check, done } from "./harness";
import { root } from "./folders";

const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
const failure = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
/** Every write opens (and so empties) its file, and then finds no space. */
async function fullDisk(fn: () => unknown): Promise<unknown> {
  fs.writeFileSync = ((f: fs.PathOrFileDescriptor, _d: string, o?: fs.WriteFileOptions) => {
    if (typeof f !== "number") real.writeFileSync(f, "", o);
    throw failure("ENOSPC");
  }) as typeof fs.writeFileSync;
  try { return await fn(); } catch (e) { return e; } finally { fs.writeFileSync = real.writeFileSync; }
}
const names = () => fs.readdirSync(root).filter((n) => n.endsWith(".part"));

// --- One file ---
const file = path.join(root, "state.json");
writeFileSafe(file, "first");
writeFileSafe(file, "second");
check("a file is replaced", fs.readFileSync(file, "utf8") === "second" && names().length === 0, names());
const e = await fullDisk(() => writeFileSafe(file, "third"));
check("a full disk is reported", (e as NodeJS.ErrnoException).code === "ENOSPC", String(e));
check("…and the old content stays, with no unfinished file left", fs.readFileSync(file, "utf8") === "second" && names().length === 0, names());
check("only this user can read it (macOS, Linux)", process.platform === "win32" || (fs.statSync(file).mode & 0o777) === 0o600, fs.statSync(file).mode.toString(8));

let busy = 3;
fs.renameSync = ((a: string, b: string) => { if (busy-- > 0) throw failure("EPERM"); real.renameSync(a, b); }) as typeof fs.renameSync;
writeFileSafe(file, "fourth");
fs.renameSync = real.renameSync;
check("a file another program holds for a moment is still replaced", fs.readFileSync(file, "utf8") === "fourth", busy);

real.writeFileSync(`${file}.part`, "left by a crash");
fs.mkdirSync(path.join(root, "copy.part", "inner"), { recursive: true });
removeParts(root);
check("unfinished files and folders of a crash are removed", names().length === 0 && fs.existsSync(file), names());

// --- What the user would lose ---
const keysFile = path.join(root, "connections.json");
const keys = createKeyStore(keysFile);
await keys.setPlatform("kraken", { api_key: "first-key-0001", api_secret: "c2VjcmV0" });
await fullDisk(() => keys.setPlatform("bybit", { api_key: "second-key-0002", api_secret: "secret" }));
check("a full disk doesn't erase the platform keys", createKeyStore(keysFile).status().platforms.map((p) => p.provider).join() === "kraken", fs.readFileSync(keysFile, "utf8").length);

const aiFile = path.join(root, "ai.json");
await createAiSettings(aiFile).set({ provider: "openrouter", key: "sk-or-test-000000000001" });
await fullDisk(() => createAiSettings(aiFile).set({ provider: "openrouter", model: "other/model" }));
check("…nor the AI key", (await createAiSettings(aiFile).status()).configured, fs.readFileSync(aiFile, "utf8").length);

const lockFile = path.join(root, "lock.json");
await createLock(lockFile).set("correct horse", undefined, 15);
await fullDisk(() => createLock(lockFile).set("another one", "correct horse", 15));
check("…nor the app lock", createLock(lockFile).status().enabled, fs.readFileSync(lockFile, "utf8").length);

// --- Folders ---
const from = path.join(root, "Данни é"), to = path.join(root, "Копие é");
fs.mkdirSync(path.join(from, "под"), { recursive: true });
real.writeFileSync(path.join(from, "файл.txt"), "x".repeat(1000));
real.writeFileSync(path.join(from, "под", "é.txt"), "y");
fs.utimesSync(path.join(from, "файл.txt"), new Date(2020, 1, 2), new Date(2020, 1, 2));
copyTree(from, to);
check("a folder with Cyrillic and accented names is copied, times included", treeSize(to) === 1001 && fs.readFileSync(path.join(to, "под", "é.txt"), "utf8") === "y"
  && fs.statSync(path.join(to, "файл.txt")).mtime.getFullYear() === 2020, fs.readdirSync(to));
privateDir(to);
check("a private folder is only for this user (macOS, Linux)", process.platform === "win32" || (fs.statSync(to).mode & 0o777) === 0o700, fs.statSync(to).mode.toString(8));

done();
