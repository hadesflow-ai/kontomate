/**
 * The desktop app's dialogs when it can't start (electron/recover.ts), with the buttons pressed by the test.
 * Run: npm run test:server
 */
import fs from "node:fs";
import path from "node:path";
import { recover, type Box, type RecoverOptions } from "../../electron/recover";
import { resolveAppDir } from "../datadir";
import { StartError, type StartProblem } from "../recovery";
import { START_TEXTS } from "../start-texts";
import type { UpdateHooks, UpdateStatus } from "../update";
import { check, done } from "./harness";
import { root } from "./folders";

const t = START_TEXTS.en;
let n = 0;
/** An app folder; copies: folders in backups/ that look like good copies. */
function folder(...copies: string[]): string {
  const dir = path.join(root, `app-${n++}`);
  for (const d of ["data", ...copies.map((c) => `backups/${c}`)]) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, d, "PG_VERSION"), "16");
  }
  return dir;
}
/** Presses the buttons in turn (by their text); closing the dialog = "close". Returns what was shown and the outcome. */
async function press(problem: StartProblem, dir: string, buttons: string[], more: Partial<RecoverOptions> & { base?: string; failedCopy?: string } = {}) {
  const shown: Box[] = [];
  const next = await recover({
    error: new StartError(problem, { folder: dir, version: "0.2.0", error: "details", who: "pid 1", failedCopy: more.failedCopy }),
    baseDir: more.base ?? dir, version: "0.2.0", lang: "en", updates: null, pollMs: 1,
    ask: async (box) => {
      shown.push(box);
      const want = buttons.shift();
      if (want === undefined) throw new Error(`no more buttons to press at: ${box.message}`);
      const i = want === "close" ? box.buttons.length - 1 : box.buttons.findIndex((b) => b.includes(want));
      if (i < 0) throw new Error(`no button "${want}" in ${box.buttons.join(" | ")}`);
      return i;
    },
    pickFile: async () => null, pickFolder: async () => null, openPage: () => {}, ...more,
  }).catch((e: Error) => e.message);
  return { next, shown, note: ((): Record<string, unknown> | null => { try { return JSON.parse(fs.readFileSync(path.join(dir, "restore.json"), "utf8")); } catch { return null; } })() };
}
const updates = (state: UpdateStatus["state"], after: UpdateStatus["state"] = state): UpdateHooks & { checks: number } => {
  let s: UpdateStatus = { version: "0.2.0", enabled: true, state: "idle", mode: "install", available: "0.2.1", releases_url: "https://example.com/releases" };
  const u = { checks: 0, status: () => s, setEnabled: () => {}, install: () => {},
    check: async () => { u.checks += 1; s = { ...s, state }; setTimeout(() => { s = { ...s, state: after }; }, 5); return s; } };
  return u;
};

// --- The database doesn't open ---
const old = "before-restore-20261220-080000", newer = "pre-upgrade-0.1.2-20261224-080000";
let dir = folder(old, newer);
let r = await press("unreadable", dir, [t.btn_restore]);
check("one click restores the newest copy", r.next === "restart" && String(r.note?.file).endsWith(newer), r);
check("…and the dialog says which one that is", r.shown[0].detail.includes("Before the update from version 0.1.2, 24 December 2026"), r.shown[0]);
dir = folder(old, newer);
r = await press("unreadable", dir, [t.btn_which, "Before a restore", ]);
check("another copy can be chosen", r.next === "restart" && String(r.note?.file).endsWith(old), r);
r = await press("unreadable", folder(old, newer), [t.btn_restore], { failedCopy: newer });
check("the copy that has just failed isn't offered again", String(r.note?.file).endsWith(old) && r.shown[0].detail.startsWith(`“${newer}”`), r);
const text = path.join(root, "notes.txt");
fs.writeFileSync(text, "hello");
dir = folder();
r = await press("unreadable", dir, [t.btn_file, t.btn_ok, t.btn_file, "close"], { pickFile: async () => text });
check("without a copy a file can be chosen; a wrong one is refused and asked again", r.next === "restart" || (r.next === "quit" || String(r.next).startsWith("no more")) && r.shown[0].detail.includes(t.no_backup) && r.shown[1].message === t.bad_file && r.note === null, r);
dir = folder(old);
r = await press("unreadable", dir, [t.btn_empty, t.btn_back, t.btn_empty, t.btn_empty]);
check("starting without data is asked twice, and keeps the damaged files", r.next === "restart" && r.note?.file === "" && r.note?.unreadable === true && r.shown.length === 4 && r.shown[1].detail.includes(path.join(dir, "backups")), r);
r = await press("unreadable", folder(old), [t.btn_again]);
check("trying again starts a new process", r.next === "restart" && r.note === null, r);
r = await press("unreadable", folder(old), ["close"]);
check("closing the dialog changes nothing", r.next === "quit" && r.note === null, r);

// --- The data isn't there ---
const base = path.join(root, "base"), gone = path.join(root, "disk");
fs.mkdirSync(base);
const point = () => fs.writeFileSync(path.join(base, "location.json"), JSON.stringify({ dir: gone }));
point();
r = await press("missing", gone, [t.btn_again], { base });
check("the disk is connected: try again in the same process", r.next === "again" && r.shown[0].detail.includes(gone), r);
const found = folder();
r = await press("missing", gone, [t.btn_folder, t.btn_ok, t.btn_folder], { base, pickFolder: ((picks) => async () => picks.shift()!)([root, path.join(found, "data")]) });
check("the folder can be chosen; one without data is refused", r.next === "again" && r.shown[1].message === t.bad_folder && resolveAppDir(base) === found, [r, resolveAppDir(base)]);
point();
r = await press("missing", gone, [t.btn_empty, t.btn_empty], { base });
check("starting without data goes back to the app's own folder", r.next === "empty" && resolveAppDir(base) === base && !fs.existsSync(gone), r);

// --- An update that can't open the data ---
dir = folder(old);
let u = updates("downloading", "ready");
r = await press("update_failed", dir, [t.btn_update, t.btn_ok, t.btn_install], { updates: u });
check("a fixed version is downloaded and installed", r.next === "install" && r.shown[1].message.includes("0.2.1") && r.note === null, r);
u = updates("latest");
r = await press("update_failed", dir, [t.btn_update, t.btn_ok, "close"], { updates: u });
check("nothing newer yet: said, and asked again", r.next === "quit" && r.shown[1].message === t.update_none && u.checks === 2, r);
let opened = "";
r = await press("update_failed", dir, [t.btn_update, t.btn_page, "close"], { updates: updates("available"), openPage: (url) => { opened = url; } });
check("where the app can't install it, the download page opens", opened === "https://example.com/releases", opened);
u = updates("error");
u.status = ((s) => () => ({ ...s(), enabled: false }))(u.status);
r = await press("in_use", dir, ["close"], { updates: u });
check("with the updates switch off, nothing is looked up unasked", u.checks === 0, u.checks);
check("data in use, or a full disk: try again or quit", r.shown[0].buttons.join() === [t.btn_again, t.btn_quit].join(), r.shown[0].buttons);

done();
