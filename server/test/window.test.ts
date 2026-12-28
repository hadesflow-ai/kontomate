/**
 * The desktop window: which links open, which permissions the page has, and what a desktop notification may say.
 * Run: npm run test:server
 */
import fs from "node:fs";
import { notesToShow, type Note } from "../../electron/notes";
import { externalLink, isApp, limitPermissions } from "../../electron/window";
import { startApp } from "../app";
import { createLock } from "../lock";
import { appFolder, staticDir, until } from "./folders";
import { check, done } from "./harness";

const APP = "http://127.0.0.1:50001";

// --- Links ---
const links = ["https://example.com/a?b=1", "HTTPS://Example.com", "http://example.com", "file:///C:/Windows/System32/calc.exe", "ms-settings:about", "mailto:a@example.com",
  "javascript:alert(1)", "//example.com", "", `${APP}/budget`].map(externalLink);
check("only an https address is opened outside the window", links.slice(0, 2).join() === "https://example.com/a?b=1,https://example.com/" && links.slice(2).every((l) => l === null), links);
check("the app's own pages are known by their exact origin", isApp(`${APP}/budget`, APP) && ![`${APP}0/`, "http://127.0.0.1:5000/", "http://localhost:50001/", "not a url"].some((u) => isApp(u, APP)), null);

// --- Permissions ---
type Session = Parameters<typeof limitPermissions>[0];
type Asked = Parameters<NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>>;
let ask: (permission: string, from: string) => boolean | undefined = () => undefined;
let has: (permission: string, from: string) => boolean | undefined = () => undefined;
limitPermissions({
  setPermissionRequestHandler: (h) => { ask = (permission, from) => { let r: boolean | undefined; h?.({} as Asked[0], permission as Asked[1], (ok) => { r = ok; }, { requestingUrl: from, isMainFrame: true } as Asked[3]); return r; }; },
  setPermissionCheckHandler: (h) => { has = (permission, from) => h?.(null, permission as never, from, { isMainFrame: true } as never); },
}, APP);
check("the Copy buttons work", ask("clipboard-sanitized-write", `${APP}/settings`) === true && has("clipboard-sanitized-write", `${APP}/`) === true, null);
const others = ["media", "clipboard-read", "geolocation", "notifications", "openExternal", "display-capture", "fileSystem", "fullscreen", "hid", "serial", "usb", "midi", "idle-detection", "something new"];
check("the page may do nothing else", others.every((p) => ask(p, `${APP}/`) === false && has(p, `${APP}/`) === false), others.filter((p) => ask(p, `${APP}/`) || has(p, `${APP}/`)));
const foreign = ["https://example.com/", `${APP}0/`, "null", ""];
check("another page may not even do that", foreign.every((u) => ask("clipboard-sanitized-write", u) === false && has("clipboard-sanitized-write", u) === false), null);

// --- What a notification says ---
const items: Note[] = [{ title: "Large expense: €1,250.00", body: "Casino — Current account, 24 Dec.", link: "/transactions" }, { title: "Budget “Food” is used up", body: "Spent €410.00 of €400.00 (103%) this month.", link: "/budget" }];
const page = (answer: () => unknown) => ({ executeJavaScript: async () => answer() });
const show = (more: Partial<Parameters<typeof notesToShow>[1]>) => notesToShow(items, { locked: false, page: page(() => false), lang: "en", patienceMs: 50, ...more });
const neutral = (n: Note[]) => n.length === 1 && n[0].title === "KontoMate" && n[0].link === "/alerts" && n[0].body.length > 10 && !/\d|€|Casino|Food/.test(n[0].body);
check("amounts are shown: the notification says everything", JSON.stringify(await show({})) === JSON.stringify(items), null);
check("amounts are hidden: it only says that there is something new", neutral(await show({ page: page(() => true) })), await show({ page: page(() => true) }));
check("the app is locked: the same, whatever the page says", neutral(await show({ locked: true })), await show({ locked: true }));
check("no window, no answer or an error counts as hidden", neutral(await show({ page: undefined })) && neutral(await show({ page: { executeJavaScript: () => new Promise(() => {}) } }))
  && neutral(await show({ page: page(() => { throw new Error("no storage"); }) })) && neutral(await show({ page: page(() => undefined) })), null);
check("nothing new, nothing shown", (await notesToShow([], { locked: true, page: undefined, lang: "en" })).length === 0, null);
let code = "";
await show({ page: { executeJavaScript: async (c) => { code = c; return false; } } });
const key = /STORAGE_KEY = "([^"]+)"/.exec(fs.readFileSync("src/lib/privacy.tsx", "utf8"))?.[1];
check("the page is asked for the switch it really uses", !!key && code.includes(`"${key}"`) && fs.readFileSync("src/lib/privacy.tsx", "utf8").includes('localStorage.getItem(STORAGE_KEY) === "1"'), { key, code });

// --- The running app says whether it is locked ---
const dir = appFolder("window");
await createLock(`${dir}/lock.json`).set("correct horse", undefined, 0);
const every = globalThis.setInterval;
globalThis.setInterval = ((f: () => void, ms: number) => every(f, ms === 60_000 ? 100 : ms)) as typeof setInterval; // the jobs look once a minute
const seen: string[] = [];
const app = await startApp({ appDir: dir, staticDir, version: "test", log: () => {}, onNotify: (notes, locked) => { for (const n of notes) seen.push(`${n.title} ${locked}`); } });
globalThis.setInterval = every;
const add = (title: string) => app.db.all("SELECT api.notify('system', $1, 'b')", [title]);
let n = 0; // the first look only remembers where it is
await until(async () => { await add(`before ${++n}`); return seen.length > 0; });
const api = (body: object) => fetch(`${app.server.url}/api/lock`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `kontomate_local=${fs.readFileSync(`${dir}/token`, "utf8").trim()}` }, body: JSON.stringify(body) }).then((r) => r.status);
const unlocked = await api({ action: "unlock", password: "correct horse" });
await add("after");
await until(() => seen.some((s) => s.startsWith("after")));
check("a notification comes with the state of the lock", unlocked === 200 && seen[0]?.endsWith(" true") && seen.at(-1) === "after false", { unlocked, seen });
await app.close();

done();
