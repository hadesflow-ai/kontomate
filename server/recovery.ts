/**
 * When KontoMate can't start: what went wrong, what to say about it, and which copies of the data could come back.
 * Nothing here needs the database. The desktop app shows it in native dialogs (electron/recover.ts), `npm run serve`
 * on the console (server/standalone.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { listCopies, type Copy } from "./backup";
import { OpenError } from "./db";
import { freeBytes, writeFileSafe } from "./files";
import { formatDate, startText, toLang, type Lang } from "./start-texts";

/** Each has a title and a "_text" in start-texts.ts. */
export type StartProblem = "unreadable" | "update_failed" | "missing" | "in_use" | "disk_full" | "port_in_use" | "other";

export interface StartInfo {
  /** The folder with the data; "" when it isn't known. */
  folder: string;
  error?: string;
  version?: string;
  port?: number;
  /** in_use: the other process. */
  who?: string;
  /** A backup that was asked for and couldn't be put back at this start. */
  failedCopy?: string;
}

export class StartError extends Error {
  constructor(readonly problem: StartProblem, readonly info: StartInfo) {
    super(info.error ?? problem);
  }
}

/** With less room than this, a failed start is most likely the full disk. */
const FULL = 20 * 1024 ** 2;

export function toStartError(e: unknown, info: StartInfo): StartError {
  if (e instanceof StartError) return e;
  const error = e instanceof Error ? e.message : String(e);
  const code = (e as NodeJS.ErrnoException)?.code;
  const free = freeBytes(info.folder);
  if (code === "ENOSPC" || (free !== null && free < FULL)) return new StartError("disk_full", { ...info, error });
  if (code === "EADDRINUSE") return new StartError("port_in_use", { ...info, error });
  if (e instanceof OpenError) return new StartError(e.stage === "open" ? "unreadable" : "update_failed", { ...info, error });
  return new StartError("other", { ...info, error });
}

/** A restore_* code (restore.ts) in words. */
export function restoreProblem(code: string, lang: Lang): string {
  const [name, version = ""] = code.split(":");
  const key = ({ restore_newer_version: "newer_file", restore_too_big: "too_big", restore_no_space: "no_space" } as const)[name];
  return startText(lang, key ?? "bad_file", { version });
}

export function explain({ problem, info }: StartError, lang: Lang): { title: string; text: string } {
  const params = { ...info, error: info.error?.startsWith("restore_") ? restoreProblem(info.error, lang) : info.error ?? "" };
  const title = startText(lang, problem, params);
  if (problem === "missing" && !info.folder) return { title, text: startText(lang, "missing_unknown") };
  const text = startText(lang, `${problem}_text`, params);
  return { title, text: info.failedCopy ? `${startText(lang, "copy_failed", { name: info.failedCopy })}\n\n${text}` : text };
}

export const copyLabel = (c: Copy, lang: Lang) => startText(lang, `kind_${c.kind}`, { date: formatDate(lang, c.created), version: c.version ?? "" });

/** The copies to offer: not the one that has just failed. */
export const copiesToOffer = ({ info }: StartError): Copy[] => listCopies(path.join(info.folder, "backups")).filter((c) => c.name !== info.failedCopy);

/** For the console of `npm run serve`. */
export function consoleHelp(err: StartError, lang: Lang): string {
  const { title, text } = explain(err, lang);
  const lines = [title, "", text];
  if (err.problem === "unreadable" || err.problem === "missing") {
    const copies = copiesToOffer(err).slice(0, 8);
    if (copies.length) {
      lines.push("", startText(lang, "console_restore"));
      for (const c of copies) lines.push(`  --restore ${c.name}   (${copyLabel(c, lang)})`);
    } else if (err.problem === "unreadable") {
      lines.push("", startText(lang, "no_backup"), "  --restore <file.tar.gz>");
    }
    lines.push("", startText(lang, "console_empty"), "  --new");
  }
  return lines.join("\n");
}

// The language of these texts: the app's own setting, kept in a small file because the database may not open.
const LANGUAGE = "language";

export function rememberLanguage(folders: string[], language: unknown): void {
  const lang = typeof language === "string" ? toLang(language) : null;
  if (!lang) return;
  for (const dir of new Set(folders)) {
    const file = path.join(dir, LANGUAGE);
    try { if (readText(file) !== lang) writeFileSafe(file, lang); } catch { /* only a help for bad days */ }
  }
}

export function startLanguage(folders: string[], locale: string = Intl.DateTimeFormat().resolvedOptions().locale): Lang {
  for (const dir of folders) {
    const lang = toLang(readText(path.join(dir, LANGUAGE)));
    if (lang) return lang;
  }
  return toLang(locale) ?? "en";
}

export const readText = (file: string): string => { try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; } };
