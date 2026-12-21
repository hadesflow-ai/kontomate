/**
 * POST /api/import-extract: reads a statement, a positions screenshot or a purchase document with the user's AI
 * and returns rows for the user to review. Nothing is saved here: the Import page saves what the user confirms
 * (transactions.import / portfolio.import_holdings / portfolio.record_purchases).
 *
 * Ported from the n8n workflow "Statement Import": photos go to the model as images, PDFs as their text (unpdf),
 * CSV and text as they are (the browser has already turned Excel and XML into CSV). One file = about a month
 * (import-size.ts). The file is read in memory and never stored.
 */
import { extractText, getDocumentProxy } from "unpdf";
import type { Ai, ContentPart } from "./client";
import { IMPORT_SCHEMA, IMPORT_SYSTEM } from "./prompts";
import { redact } from "./redact";
import { MAX_PDF_PAGES, sizeIssue } from "./import-size";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const TEXT_TYPES = new Set(["text/csv", "text/plain", "application/vnd.ms-excel"]);
const KINDS = ["transactions", "holdings", "purchases"] as const;
const LANGUAGES = ["en", "bg", "de", "es", "fr", "it", "pl", "ro"];
const MAX_TEXT = 60_000;

export type ImportKind = (typeof KINDS)[number];

export class ImportError extends Error {}

/** Printable text on one line, at most max characters (the platform hint reaches the prompt). */
const oneLine = (v: unknown, max: number) =>
  typeof v === "string" ? [...v].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("").trim().slice(0, max) : "";

export interface Extracted { platform: string | null; currency: string | null; notes: string | null; rows: unknown[] }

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

  let content: string | ContentPart[];
  if (IMAGE_TYPES.has(mime)) {
    content = [
      { type: "text", text: `${head}Extract the rows from the image.` },
      { type: "image_url", image_url: { url: `data:${mime};base64,${f.data}`, detail: "high" } },
    ];
  } else {
    const text = isPdf ? await pdfText(buf) : buf.toString("utf8");
    if (!text.trim()) throw new ImportError("import_unreadable"); // a scanned PDF without text: send a photo instead
    content = `${head}File content:\n${redact(text.slice(0, MAX_TEXT))}`;
  }

  const out = await ai.json<Partial<Extracted>>({
    schema: IMPORT_SCHEMA,
    temperature: 0,
    timeoutMs: 170_000,
    messages: [{ role: "system", content: IMPORT_SYSTEM }, { role: "user", content }],
  });
  return {
    platform: typeof out.platform === "string" && out.platform ? out.platform : platform || null,
    currency: typeof out.currency === "string" ? out.currency : null,
    notes: typeof out.notes === "string" ? out.notes : null,
    rows: Array.isArray(out.rows) ? out.rows.filter((r) => r && typeof r === "object") : [],
  };
}
