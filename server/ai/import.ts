/**
 * POST /api/import-extract: reads a statement, a positions screenshot or a purchase document with the user's AI
 * and returns rows for the user to review. Nothing is saved here: the Import page saves what the user confirms
 * (transactions.import / portfolio.import_holdings / portfolio.record_purchases).
 *
 * Photos go to the model as images, PDFs as their text (unpdf),
 * CSV and text as they are (the browser has already turned Excel and XML into CSV). One file = about a month
 * (import-size.ts). The file is read in memory and never stored.
 *
 * Nothing is lost silently: a long text is read in parts, a part whose answer the model cut off is halved and read
 * again, and what still can't be read comes back as a warning next to the rows.
 */
import { extractText, getDocumentProxy } from "unpdf";
import { AiError, type Ai, type ContentPart } from "./client";
import { IMPORT_SCHEMA, IMPORT_SYSTEM } from "./prompts";
import { redact } from "./redact";
import { MAX_PDF_PAGES, sizeIssue } from "./import-size";
import { shortIban } from "../connections/iban";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const TEXT_TYPES = new Set(["text/csv", "text/plain", "application/vnd.ms-excel"]);
const KINDS = ["transactions", "holdings", "purchases"] as const;
const LANGUAGES = ["en", "bg", "de", "es", "fr", "it", "pl", "ro"];
const MAX_TEXT = 200_000;
/** One question to the AI: about 150 rows, so the answer fits and comes within the time. */
const PART_CHARS = 20_000, PART_LINES = 150;
/** The page waits 3 minutes. */
const TIME_MS = 170_000, MIN_TIME_MS = 15_000;
const AT_ONCE = 3, RATE_LIMIT_WAIT_MS = 5000;

export type ImportKind = (typeof KINDS)[number];

export class ImportError extends Error {}

/** Printable text on one line, at most max characters (the platform hint reaches the prompt). */
const oneLine = (v: unknown, max: number) =>
  typeof v === "string" ? [...v].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("").trim().slice(0, max) : "";

export interface ImportWarning {
  /**
   * answer_cut: the AI's answer was cut off, so rows after the last one are missing · part_failed: `failed` of `parts`
   * parts of the file couldn't be read · rows_missing: the file has `lines` lines with a date and an amount, but only
   * `rows` rows came back.
   */
  code: "answer_cut" | "part_failed" | "rows_missing";
  file: string;
  rows?: number;
  lines?: number;
  failed?: number;
  parts?: number;
}

export interface Extracted {
  platform: string | null;
  currency: string | null;
  notes: string | null;
  rows: unknown[];
  /** The statement's own account, "BG…5501". */
  iban: string | null;
  /** First and last day the statement covers. */
  period: { from: string; to: string } | null;
  closing_balance: { amount: number; date: string | null } | null;
  /** Lines of the file with a date and an amount; null for a photo. */
  amount_lines: number | null;
  warnings: ImportWarning[];
}

/** What the model answers for a file or a part of it (IMPORT_SCHEMA). */
type Answer = Partial<Record<"platform" | "currency" | "notes" | "iban" | "period_from" | "period_to" | "closing_balance" | "closing_date", unknown>> & { rows?: unknown };

async function pdfText(buf: Buffer): Promise<string> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buf));
  } catch {
    throw new ImportError("import_unreadable");
  }
  if (pdf.numPages > MAX_PDF_PAGES) throw new ImportError("import_too_long:pages");
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

export async function extractRows(ai: Ai, body: Record<string, unknown>): Promise<Extracted> {
  const kind = body.kind as ImportKind;
  if (!KINDS.includes(kind)) throw new ImportError("invalid_import_kind");
  const f = body.file as { name?: unknown; mime?: unknown; data?: unknown } | undefined;
  const mime = typeof f?.mime === "string" ? f.mime : "";
  const isPdf = mime === "application/pdf";
  if (!f || typeof f.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(f.data) || !(IMAGE_TYPES.has(mime) || isPdf || TEXT_TYPES.has(mime))) {
    throw new ImportError("import_file_types");
  }
  const buf = Buffer.from(f.data, "base64");
  const issue = sizeIssue(mime, buf.toString("latin1"));
  if (issue) throw new ImportError(`import_too_long:${issue}`);

  const platform = oneLine(body.platform, 80);
  const language = LANGUAGES.includes(String(body.language)) ? String(body.language) : "en";
  const head = `kind: ${kind}\nplatform: ${platform}\nlanguage: ${language}\n\n`;

  const file = oneLine(f.name, 120);
  const until = Date.now() + TIME_MS;
  const read = (content: string | ContentPart[]) => ai.json<Answer>({
    schema: IMPORT_SCHEMA,
    temperature: 0,
    timeoutMs: Math.max(until - Date.now(), 1000),
    messages: [{ role: "system", content: IMPORT_SYSTEM }, { role: "user", content }],
  });

  if (IMAGE_TYPES.has(mime)) {
    const answer = await readOrKeep(() => read([
      { type: "text", text: `${head}Extract the rows from the image.` },
      { type: "image_url", image_url: { url: `data:${mime};base64,${f.data as string}`, detail: "high" } },
    ]));
    return merge([answer.value], { platform, file, lines: null, tolerance: 0, warnings: answer.cut ? [{ code: "answer_cut", file }] : [] });
  }

  const raw = isPdf ? await pdfText(buf) : buf.toString("utf8");
  if (!raw.trim()) throw new ImportError("import_unreadable"); // a scanned PDF without text: send a photo instead
  if (raw.length > MAX_TEXT) throw new ImportError("import_too_long:text");
  const text = redact(raw);
  const lines = text.split(/\r?\n/);
  // What stands above the first row (the bank, the year, the column names) goes with every part.
  const top = lines.slice(0, Math.max(lines.findIndex((l) => isRow(l)), 1)).join("\n").slice(0, 1500);
  let start = 0;
  const parts = splitLines(lines, PART_CHARS, PART_LINES).map((part) => ({ part, start: (start += part.length) - part.length, tries: 0 }));
  const queue = [...parts];
  const answers: { start: number; value: Answer }[] = [];
  const failures: unknown[] = [];
  let cut = 0;
  const time = () => until - Date.now() > MIN_TIME_MS;
  const work = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { part, start, tries } = job;
      const whole = part.length === lines.length;
      const context = start === 0 ? "" : `The file begins like this (only so that you know the columns and the year; return no rows from here):\n${top}\n\n`;
      try {
        const answer = await readOrKeep(() => read(`${head}${context}File content${whole ? "" : " (one part of the file)"}:\n${part.join("\n")}`), part.length > 1 && time());
        if (answer.cut) cut++;
        answers.push({ start, value: answer.value });
      } catch (e) {
        const code = e instanceof AiError ? e.code : "";
        if ((code === "ai_answer_cut" || (code === "ai_bad_answer" && part.length > 20)) && part.length > 1 && time()) {
          const [a, b] = halves(part);
          queue.unshift({ part: a, start, tries: 0 }, { part: b, start: start + a.length, tries: 0 });
        } else if (code === "ai_rate_limited" && parts.length > 1 && tries < 2 && time()) {
          await new Promise((r) => setTimeout(r, RATE_LIMIT_WAIT_MS));
          queue.push({ ...job, tries: tries + 1 });
        } else {
          failures.push(e);
          // The key, the credit or the model: no use asking for the other parts.
          if (["ai_key_invalid", "ai_no_credit", "ai_model_unknown"].includes(code)) failures.push(...queue.splice(0).map(() => e));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  if (!answers.length) throw failures[0];
  const warnings: ImportWarning[] = [];
  if (cut) warnings.push({ code: "answer_cut", file });
  if (failures.length) warnings.push({ code: "part_failed", file, failed: failures.length, parts: answers.length + failures.length });
  // Of a PDF, the lines with the opening and closing balance count as well, so a few rows less is normal.
  const tolerance = kind !== "transactions" ? Infinity : isPdf ? 2 : 0;
  return merge(answers.sort((a, b) => a.start - b.start).map((a) => a.value), { platform, file, lines, tolerance, warnings });
}

/** Asks; when the answer was cut off and nothing smaller can be asked, the whole rows that came are kept. */
async function readOrKeep(ask: () => Promise<Answer>, canHalve = false): Promise<{ value: Answer; cut: boolean }> {
  try {
    return { value: await ask(), cut: false };
  } catch (e) {
    const rows = !canHalve && e instanceof AiError && e.code === "ai_answer_cut" ? wholeRows(e.answer ?? "") : [];
    if (!rows.length) throw e;
    return { value: { rows }, cut: true };
  }
}

/** The complete objects in the first list of an answer that has no end. */
function wholeRows(text: string): unknown[] {
  const rows: unknown[] = [];
  let depth = 0, start = 0, quoted = false;
  for (let i = text.indexOf("["); i >= 0 && i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}" && --depth === 0) { try { rows.push(JSON.parse(text.slice(start, i + 1))); } catch { /* not a row */ } }
    else if (c === "]" && depth === 0) break;
  }
  return rows;
}

const AMOUNT = /\d[.,]\d{1,2}(?!\d)/;
const DAY = /(?<!\d)(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2}))(?!\d)/;
/** A line of the file that looks like a movement: a day, and an amount besides it. */
const isRow = (line: string) => DAY.test(line) && AMOUNT.test(line.replace(new RegExp(DAY, "g"), " "));

/** Where to cut: before a line that begins a movement, so none is split over two parts. */
function cutNear(lines: string[], i: number): number {
  for (let d = 0; d < 15; d++) for (const at of [i - d, i + d]) if (at > 0 && at < lines.length && DAY.test(lines[at].slice(0, 30))) return at;
  return i;
}
const halves = (lines: string[]): [string[], string[]] => {
  const at = cutNear(lines, Math.ceil(lines.length / 2));
  return [lines.slice(0, at), lines.slice(at)];
};
function splitLines(lines: string[], maxChars: number, maxLines: number): string[][] {
  if (lines.length < 2 || (lines.length <= maxLines && lines.reduce((n, l) => n + l.length + 1, 0) <= maxChars)) return [lines];
  return halves(lines).flatMap((half) => splitLines(half, maxChars, maxLines));
}

/** Whether the file has this amount, in any number format. */
const shows = (lines: string[], amount: number) => {
  const [whole, cents] = Math.abs(amount).toFixed(2).split(".");
  const n = new RegExp(`(?<!\\d)${[...whole].join("[ \\u00a0\\u202f.,'’]?")}${cents === "00" ? "(?:[.,]0{1,2})?" : `[.,]${cents.replace(/0$/, "0?")}`}(?!\\d)`);
  return lines.some((l) => n.test(l));
};

const rowsOf = (a: Answer) => (Array.isArray(a.rows) ? a.rows.filter((r) => r && typeof r === "object") : []);
const dayOf = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

/** The parts' answers as one, with a check against the file: the AI must not have made up the account or dropped rows. */
function merge(answers: Answer[], { platform, file, lines, tolerance, warnings }: { platform: string; file: string; lines: string[] | null; tolerance: number; warnings: ImportWarning[] }): Extracted {
  const first = (k: keyof Answer) => answers.map((a) => a[k]).find((v): v is string => typeof v === "string" && v.trim() !== "") ?? null;
  const rows = answers.flatMap(rowsOf);
  const notes = [...new Set(answers.map((a) => a.notes).filter((n): n is string => typeof n === "string" && n.trim() !== ""))];
  const iban = answers.map((a) => shortIban(typeof a.iban === "string" ? a.iban : null)).find((x) => x && (!lines || lines.some((l) => l.includes(x)))) ?? null;
  const from = answers.map((a) => dayOf(a.period_from)).filter((d) => d !== null).sort()[0], to = answers.map((a) => dayOf(a.period_to)).filter((d) => d !== null).sort().at(-1);
  // It sets the account's balance, so it must stand in the file, and parts that name different ones for the last day don't count.
  const balances = answers.flatMap((a) => (typeof a.closing_balance === "number" && (!lines || shows(lines, a.closing_balance)) ? [{ amount: a.closing_balance, date: dayOf(a.closing_date) }] : []));
  const last = balances.map((b) => b.date ?? "").sort().at(-1), latest = balances.filter((b) => (b.date ?? "") === last);
  const closing = latest.every((b) => b.amount === latest[0].amount) ? latest[0] : undefined;
  const amountLines = lines?.filter(isRow).length ?? null;
  if (amountLines !== null && amountLines - rows.length > Math.max(tolerance, tolerance && amountLines * 0.15)) {
    warnings = [...warnings, { code: "rows_missing", file, rows: rows.length, lines: amountLines }];
  }
  return {
    platform: first("platform") ?? (platform || null),
    currency: first("currency"),
    notes: notes.join(" ") || null,
    rows,
    iban,
    period: from && to && from <= to ? { from, to } : null,
    closing_balance: closing ? { amount: closing.amount, date: closing.date ?? to ?? null } : null,
    amount_lines: amountLines,
    warnings,
  };
}
