/**
 * When KontoMate can't start, the desktop app doesn't just close: native dialogs offer what helps at that point (put
 * a backup back, connect the disk, look for a fixed version). They need no database and no page. The dialogs
 * themselves are passed in (electron/main.ts), so server/test/recover.test.ts can press the buttons.
 */
import path from "node:path";
import { findData, pointTo } from "../server/datadir";
import { copiesToOffer, copyLabel, explain, restoreProblem, type StartError } from "../server/recovery";
import { requestEmptyStart, requestRestore } from "../server/restore";
import { startText, type Lang, type StartKey } from "../server/start-texts";
import type { UpdateHooks } from "../server/update";

export interface Box { type: "error" | "warning" | "question" | "info"; message: string; detail: string; buttons: string[] }

/** again: try in this process; restart: in a new one (a database that failed to open keeps its files busy on Windows). */
export type Next = "again" | "restart" | "empty" | "install" | "quit";

export interface RecoverOptions {
  error: StartError;
  baseDir: string;
  version: string;
  lang: Lang;
  /** Resolves to the number of the button; the last one when the dialog is closed. */
  ask(box: Box): Promise<number>;
  pickFile(): Promise<string | null>;
  pickFolder(): Promise<string | null>;
  updates: UpdateHooks | null;
  openPage(url: string): void;
  /** How long to look again whether a download is finished. */
  pollMs?: number;
}

type Choice = [label: string, run: () => Promise<Next | null>];

export async function recover({ error, baseDir, version, lang, ask, pickFile, pickFolder, updates, openPage, pollMs = 1_000 }: RecoverOptions): Promise<Next> {
  const t = (key: StartKey, params?: Record<string, string>) => startText(lang, key, params);
  const { problem, info: { folder } } = error;
  const tell = (message: string, type: Box["type"] = "info") => ask({ type, message, detail: "", buttons: [t("btn_ok")] });
  const { title, text } = explain(error, lang);
  const copies = folder && (problem === "unreadable" || problem === "missing") ? copiesToOffer(error) : [];

  // A version that can't start gets its fix like this: found now, installed when the app closes.
  if (updates?.status().enabled) void updates.check();

  const putBack = async (file: string | null) => {
    if (!file) return null;
    try {
      requestRestore(folder, file, version);
      return "restart" as const;
    } catch (e) {
      await tell(restoreProblem((e as Error).message, lang), "error");
      return null;
    }
  };
  const chooseCopy = async () => {
    const shown = copies.slice(0, 5);
    const i = await ask({ type: "question", message: t("which"), detail: t("which_text"), buttons: [...shown.map((c) => copyLabel(c, lang)), t("btn_file"), t("btn_back")] });
    if (i < shown.length) return putBack(shown[i].file);
    return i === shown.length ? putBack(await pickFile()) : null;
  };
  const chooseFolder = async () => {
    const chosen = await pickFolder();
    if (!chosen) return null;
    const dir = findData(chosen);
    if (!dir) { await tell(t("bad_folder"), "error"); return null; }
    pointTo(baseDir, dir);
    return "again" as const;
  };
  const startEmpty = async () => {
    const stays = problem === "unreadable" ? path.join(folder, "backups") : folder;
    if (await ask({ type: "warning", message: t("empty"), detail: stays ? t("empty_text", { folder: stays }) : "", buttons: [t("btn_empty"), t("btn_back")] }) !== 0) return null;
    if (problem === "unreadable") { requestEmptyStart(folder); return "restart" as const; }
    pointTo(baseDir, baseDir); // the folder that was moved is gone: begin in the app's own one
    return "empty" as const;
  };
  const lookForVersion = async () => {
    if (!updates || updates.status().state === "unsupported") { openPage(updates?.status().releases_url ?? "https://kontomate.com"); return null; }
    let s = updates.status();
    if (s.state !== "ready" && s.state !== "downloading") s = await updates.check();
    if (s.state === "downloading") {
      await tell(t("update_loading", { version: s.available ?? "" }));
      while ((s = updates.status()).state === "downloading") await new Promise((r) => setTimeout(r, pollMs));
    }
    const params = { version: s.available ?? "" };
    if (s.state === "ready") return await ask({ type: "question", message: t("update_ready", params), detail: "", buttons: [t("btn_install"), t("btn_back")] }) === 0 ? "install" as const : null;
    if (s.state === "available") {
      if (await ask({ type: "question", message: t("update_page", params), detail: "", buttons: [t("btn_page"), t("btn_back")] }) === 0) openPage(s.releases_url);
      return null;
    }
    await tell(t(s.state === "latest" ? "update_none" : "update_offline"));
    return null;
  };

  for (;;) {
    const choices: Choice[] = [];
    if (problem === "unreadable") {
      if (copies.length) choices.push([t("btn_restore"), () => putBack(copies[0].file)], [t("btn_which"), chooseCopy]);
      else choices.push([t("btn_file"), async () => putBack(await pickFile())]);
    }
    if (problem === "update_failed" || problem === "other") choices.push([t("btn_update"), lookForVersion]);
    choices.push([t("btn_again"), async () => (problem === "missing" || problem === "in_use" ? "again" : "restart")]);
    if (problem === "missing") {
      choices.push([t("btn_folder"), chooseFolder]);
      if (copies.length) choices.push([t("btn_which"), chooseCopy]);
    }
    if (problem === "unreadable" || problem === "missing") choices.push([t("btn_empty"), startEmpty]);
    choices.push([t("btn_quit"), async () => "quit"]);

    const newest = problem !== "unreadable" ? "" : `\n\n${copies.length ? t("newest", { copy: copyLabel(copies[0], lang) }) : t("no_backup")}`;
    const i = await ask({ type: "error", message: title, detail: text + newest, buttons: choices.map((c) => c[0]) });
    const next = await (choices[i] ?? choices[choices.length - 1])[1]();
    if (next) return next;
  }
}
