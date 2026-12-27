/**
 * What the tests of the running app share: a server without a window for each one, with its own throwaway folder, a
 * page in a real browser, and a note of everything that went wrong on either side.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { fakeAi } from "./fake-ai.mjs";

export const root = path.resolve(import.meta.dirname, "..", "..");
/** Pictures and logs of what failed, and the pictures of --shots (git-ignored). */
export const results = path.join(root, "app-test-results");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kontomate-app-tests-"));

/** How long to wait for something on the page: only a failure takes that long, also on a slow computer. */
const PATIENCE_MS = 30_000;

/** Waits until a condition holds, and says what was expected when it doesn't. */
export async function until(what, ok, ms = PATIENCE_MS) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    if (await ok()) return;
    if (Date.now() > end) throw new Error(`expected ${what}`);
  }
}

/** Waits until `read` gives `expected`; the message has both. */
export async function same(what, read, expected, ms) {
  let got;
  const text = (v) => (typeof v === "string" ? `"${v}"` : JSON.stringify(v));
  await until("", async () => text(got = await read()) === text(expected), ms).catch(() => { throw new Error(`${what}: expected ${text(expected)}, got ${text(got)}`); });
}

function removeFolder(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a file still open on Windows: the system cleans its temp folder */ }
}

// --- The server -----------------------------------------------------------------------------------------------------

const servers = new Set();
const network = pathToFileURL(path.join(import.meta.dirname, "network.mjs")).href;

/** `npm run serve` for a folder; port 0 is a free one. */
async function startServer(dir, port = 0) {
  const child = spawn(process.execPath, ["--import", network, path.join(root, "dist-electron", "serve.mjs")],
    { cwd: root, env: { ...process.env, KONTOMATE_DIR: dir, KONTOMATE_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  servers.add(child);
  const ended = new Promise((r) => child.on("close", r)).then(() => servers.delete(child));
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
  const kill = () => { child.kill("SIGKILL"); return ended; };
  /** Closes it as Ctrl+C does; Windows has no signal for that, so network.mjs passes it on. */
  const stop = async () => { child.send("close"); await until("the server to close", () => !servers.has(child)); };
  try {
    await until("the server to start", () => { if (!servers.has(child)) throw new Error("the server ended"); return out.includes("Open KontoMate:"); }, 90_000);
  } catch (e) {
    await kill();
    throw new Error(`${e.message}\n${out}`);
  }
  const url = new URL(out.match(/Open KontoMate: (\S+)/)[1]);
  const headers = { "Content-Type": "application/json", Cookie: `kontomate_local=${url.searchParams.get("t")}` };
  /** A call without the page, to prepare something or look it up. */
  const api = async (route, body) => {
    const r = await fetch(new URL(`/api/${route}`, url), { method: "POST", headers, body: JSON.stringify(body) });
    const answer = await r.json();
    if (!r.ok) throw new Error(`${route} ${JSON.stringify(body)}: ${answer.error}`);
    return answer;
  };
  return { url, stop, kill, api, finance: (method, params = {}) => api("finance", { method, params }), log: () => out };
}

/**
 * Folders that tests copy, because a new database takes ten seconds: "empty" is an account without data after its first
 * start, "demo" has the demo data. The jobs of the first minute (prices, alerts, the day's net worth) are done in both.
 */
const template = (name) => path.join(temp, `template-${name}`);
export async function makeTemplate(name) {
  const dir = template(name);
  const server = await startServer(dir);
  if (name === "demo") await server.finance("demo.load");
  await server.finance("settings.set", { key: "onboarding", value: { done: true, checklist_hidden: true } });
  const jobs = path.join(dir, "jobs.json");
  await until("the first jobs to be done", () => fs.existsSync(jobs) && JSON.parse(fs.readFileSync(jobs, "utf8")).daily, 60_000);
  await server.stop();
}

// --- The browser ----------------------------------------------------------------------------------------------------

let browser;
/** The Chrome or Edge of this computer, with a new profile and no way out to the internet. */
export async function openBrowser() {
  const options = { args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] };
  browser = await chromium.launch({ channel: "chrome", ...options }).catch(() => chromium.launch({ channel: "msedge", ...options }))
    .catch(() => { throw new Error("These tests need Google Chrome or Microsoft Edge on this computer."); });
}

export async function closeAll() {
  await browser?.close();
  for (const child of servers) child.kill("SIGKILL");
}
process.on("exit", () => {
  for (const child of servers) child.kill("SIGKILL");
  removeFolder(temp);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

/**
 * The app for one test: a server with a copy of a template's folder ("new": a folder that doesn't exist yet), an empty
 * window of its own (start() opens the app in it), and an AI that is only set up with `ai: true`.
 */
export async function openApp(name, { data = "empty", width = 1280, height = 900, theme = "light", ai: withAi = false } = {}) {
  const dir = path.join(temp, name);
  if (data !== "new") fs.cpSync(template(data), dir, { recursive: true });
  let server = await startServer(dir);
  const ai = await fakeAi();
  if (withAi) await server.api("ai", { action: "set", provider: "custom", base_url: ai.url, model: "fake" });
  let logs = "";
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, locale: "en-GB", reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(PATIENCE_MS);

  // What the console and the network say. A healthy page has no problems; a test that causes one takes it off the list.
  const lines = [], problems = [], open = new Set();
  const problem = (text) => { lines.push(text); problems.push(text); };
  page.on("console", (m) => (["error", "warning"].includes(m.type()) ? problem : (t) => lines.push(t))(`console ${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => problem(`error on the page: ${e.stack ?? e}`));
  page.on("request", (r) => {
    open.add(r);
    if (!r.url().startsWith(server.url.origin) && !/^(data|blob):/.test(r.url())) problem(`a request to another address: ${r.url()}`);
  });
  page.on("response", (r) => { if (r.status() >= 400) problem(`${r.status()} from ${r.url()} for ${r.request().postData() ?? ""}`); });
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => { open.delete(r); if (r.failure()?.errorText !== "net::ERR_ABORTED") problem(`${r.failure()?.errorText}: ${r.url()}`); });

  const app = {
    page, dir, problems, ai,
    menu: page.getByRole("navigation", { name: "Menu" }),
    api: (...args) => server.api(...args),
    finance: (...args) => server.finance(...args),
    /**
     * Until the page shows what it asked for: no request on its way and no placeholder left. The look has the lowest
     * priority in the page, so what the last click asked for comes first, also on a slow computer.
     */
    async settled() {
      let quiet = 0;
      const placeholders = () => scheduler.postTask(() => document.querySelectorAll("[aria-busy=true], [aria-label=Loading]").length, { priority: "background" });
      await until("the page to finish loading", async () => {
        const waiting = await page.evaluate(placeholders).catch(() => 1); // the page is just being left
        quiet = waiting || open.size ? 0 : quiet + 1;
        return quiet === 3;
      });
    },
    /** Opens the link that the server printed. */
    async start() {
      await page.goto(server.url.href);
      await page.getByRole("heading", { level: 1 }).waitFor();
      await app.settled();
    },
    /** Opens an address of the app, as a bookmark does. */
    async go(to = "/") {
      await page.goto(new URL(to, server.url).href);
      await page.getByRole("heading", { level: 1 }).waitFor();
      await app.settled();
    },
    /** Stops the server and starts it again with the same folder and port, as after closing and opening the app. */
    async restart() {
      await server.stop();
      logs += `${server.log()}\n--- stopped ---\n`;
      server = await startServer(dir, server.url.port);
      await page.goto(server.url.href);
    },
    /** What went wrong without the test asking: on the page, and in the server's log. */
    wrong: () => [...problems, ...(logs + server.log()).split("\n").filter((line) => /\b(fail(ed|ure)?|error|exception)\b/i.test(line))],
    /** What to look at when a test failed. */
    async evidence(to) {
      fs.mkdirSync(to, { recursive: true });
      await page.screenshot({ path: path.join(to, "page.png"), fullPage: true }).catch(() => {});
      fs.writeFileSync(path.join(to, "console.txt"), [`${page.url()}`, ...lines].join("\n"));
      fs.writeFileSync(path.join(to, "server.txt"), logs + server.log());
    },
    async close() {
      await context.close();
      await ai.close();
      await server.kill();
      removeFolder(dir);
    },
  };
  return app;
}

/** Clicks through the menu as a user does, every page and every tab of it, and calls `look` with the name of each. */
export async function everyPage({ page, menu, settled }, look) {
  const openMenu = async () => {
    if (page.viewportSize().width < 768) await page.getByRole("button", { name: "Menu" }).click();
    await menu.waitFor();
  };
  const see = async (name) => {
    await settled();
    await look(name, new URL(page.url()).pathname);
    if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape"); // "By hand" opens the form for an account
  };
  await openMenu();
  for (let i = 0; i < await menu.getByRole("link").count(); i++) {
    const link = menu.getByRole("link").nth(i), name = (await link.innerText()).split("\n")[0];
    await link.click();
    await see(name);
    const tabs = page.getByRole("main").getByRole("navigation", { name }).getByRole("link");
    for (let j = 1; j < await tabs.count(); j++) {
      const tab = await tabs.nth(j).innerText();
      await tabs.nth(j).click();
      await see(`${name}, ${tab}`);
    }
    await openMenu();
  }
}
