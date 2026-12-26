// Excel and XML statements become CSV text in the browser (04.12.2026: DSK, Bulgaria's largest bank, offers
// Excel, Word and XML downloads). The import then goes the CSV way it always went: /api/import-extract sees a
// text/csv file, and the row limit (MAX_CSV_ROWS) applies as for a CSV.
// No library: an .xlsx is a ZIP of XML files, read with the browser's own DecompressionStream and the small XML
// reader below, which knows a tag by its name without the prefix (some programs write <x:row>).
//   .xlsx, .xls saved as XML → the visible sheet with the most rows (shared and inline strings, numbers; dates as
//                              YYYY-MM-DD), and with it the sheets that have the same header: one per month
//   .xls saved as HTML       → the same with its tables (what many banks call "Excel")
//   .xls in the old binary format → not readable here: the error asks for .xlsx, CSV or PDF
//   .xml                     → a CAMT statement: its entries; any other: the records that repeat most, one row each
//   .csv, .txt               → as they are; from an old code page into UTF-8, the only one the server reads
import { getLanguage } from "@/i18n";

export class SpreadsheetError extends Error {}

const lower = (f: File) => f.name.toLowerCase();
export const isSpreadsheet = (f: File) => /\.(xlsx|xls|xml)$/.test(lower(f));
const isText = (f: File) => /\.(csv|txt)$/.test(lower(f)) || f.type.startsWith("text/");

/** A CSV copy of an Excel or XML file (same name, type text/csv), or of a text in an old code page; any other file comes back as it is. */
export async function asImportable(file: File): Promise<File> {
  const sheet = isSpreadsheet(file);
  if (!sheet && !isText(file)) return file;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const csv = (text: string) => new File([text], file.name, { type: "text/csv" });
  if (sheet && bytes[0] === 0x50 && bytes[1] === 0x4b) return csv(toCsv(await xlsxRows(bytes)));  // "PK": a ZIP, so .xlsx
  if (sheet && bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new SpreadsheetError("old_xls");     // binary .xls (BIFF)
  const text = decode(bytes);
  if (!sheet) return text === new TextDecoder().decode(bytes) ? file : csv(text);
  if (!text.trim()) throw new SpreadsheetError("empty");
  if (!/^\s*</.test(text)) return csv(text);                                                      // a plain text that is only called .xls
  const isHtml = /<table[\s>]/i.test(text) && /<tr[\s>]/i.test(text);
  return csv(toCsv(isHtml ? htmlTableRows(text) : xmlRows(text)));
}

// ---- Code pages --------------------------------------------------------------------------------------------------
/** The text of a file in UTF-8, in UTF-16 or in an old code page: the one the file names, else the one it looks like. */
export function decode(bytes: Uint8Array): string {
  const as = (encoding: string) => new TextDecoder(encoding).decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return as("utf-16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return as("utf-16be");
  // Not strict: banks cut long texts in the middle of a letter, and one broken letter doesn't make it another code page.
  const text = as("utf-8"), broken = countOf(text, /\uFFFD/g);
  if (!broken || broken < countOf(text, /[\u0080-\uFFFC]/g)) return text;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const named = /encoding\s*=\s*["']([\w-]+)/i.exec(head)?.[1] ?? /charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  if (named && !/^utf/i.test(named)) try { return as(named); } catch { /* a name the browser doesn't know */ }
  return as(guess(bytes));
}
const countOf = (text: string, what: RegExp) => text.match(what)?.length ?? 0;

/** In Cyrillic whole words lie above 127, in the other languages single letters do. */
function guess(bytes: Uint8Array): string {
  const language = getLanguage();
  let high = 0, pairs = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] > 127) { high++; if (bytes[i - 1] > 127) pairs++; }
  if (pairs > high * (language === "bg" ? 0.3 : 0.6)) return "windows-1251";
  return language === "pl" || language === "ro" ? "windows-1250" : "windows-1252";
}

// ---- Rows --------------------------------------------------------------------------------------------------------
function toCsv(found: string[][]): string {
  const rows = tidy(found);
  if (!rows.length) throw new SpreadsheetError("empty");
  const width = rows.reduce((most, r) => Math.max(most, r.length), 0);
  const cell = (c: string) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c);
  return rows.map((r) => Array.from({ length: width }, (_, i) => cell(r[i] ?? "")).join(",")).join("\n");
}

const tidy = (rows: string[][]) =>
  rows.map((r) => Array.from(r, (c) => (c ?? "").replace(/\s+/g, " ").trim())).filter((r) => r.some((c) => c !== ""));

/** The sheet with the most rows and, in the file's order, those with the same header. The others (a cover, a legend) are left out. */
function joinSheets(sheets: string[][][]): string[][] {
  const all = sheets.map(tidy).map((rows) => ({ rows, head: headerAt(rows) }));
  const main = all.reduce((a, b) => (b.rows.length > a.rows.length ? b : a), { rows: [], head: -1 });
  if (main.head < 0) return main.rows;
  const header = (s: typeof main) => (s.head < 0 ? "" : s.rows[s.head].join("\n"));
  return [...main.rows.slice(0, main.head + 1), ...all.filter((s) => header(s) === header(main)).flatMap((s) => s.rows.slice(s.head + 1))];
}

/** Where the column names are: the widest row of two cells or more without a number or a date among them; -1 if there is none. */
function headerAt(rows: string[][]): number {
  const width = (r: string[]) => (r.some((c) => /^[-+\d.,:/\s]*\d[-+\d.,:/\s]*$/.test(c)) ? 0 : r.filter(Boolean).length);
  return rows.reduce((best, r, i) => (width(r) > (best < 0 ? 1 : width(rows[best])) ? i : best), -1);
}

/** Excel stores up to 17 digits (45.9 as 45.899999999999999) and shows 15. */
const shownNumber = (v: string) => (v.trim() && Number.isFinite(Number(v)) ? String(Number(Number(v).toPrecision(15))) : v);
/** "2026-12-01T00:00:00.000" → "2026-12-01", "2026-12-01T14:30:00" → "2026-12-01 14:30". */
const shownDay = (v: string) => v.slice(0, 16).replace("T", " ").replace(/ 00:00$/, "");

// ---- A small XML reader ------------------------------------------------------------------------------------------
interface El { name: string; attrs: Map<string, string>; children: El[]; text: string }

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\]\s*)?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([^\s<>/=!?]+)((?:\s+[^\s<>/=]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|</g;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const NO_ATTRS = new Map<string, string>();
const localName = (name: string) => name.slice(name.indexOf(":") + 1);
const readEntities = (s: string) => (!s.includes("&") ? s : s.replace(/&(?:#x([\da-fA-F]{1,5})|#(\d{1,6})|(\w+));/g, (all, hex, dec, name) =>
  (name ? ENTITIES[name] ?? all : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)))));

/** The root element, every name without its prefix. What isn't well-formed (a download that broke off) is refused. */
function parseXml(text: string): El {
  const top: El = { name: "", attrs: NO_ATTRS, children: [], text: "" }, open = [top];
  for (const [token, cdata, closing, name, attrs, empty, plain] of text.matchAll(TOKEN)) {
    const parent = open[open.length - 1];
    if (cdata !== undefined) parent.text += cdata;
    else if (plain !== undefined) parent.text += readEntities(plain);
    else if (name === undefined) {
      if (token === "<") throw new SpreadsheetError("bad_xml"); // else a comment or an instruction
    } else if (closing) {
      if (open.length < 2 || parent.name !== localName(name)) throw new SpreadsheetError("bad_xml");
      open.pop();
    } else {
      const el: El = { name: localName(name), attrs: attrs ? readAttrs(attrs) : NO_ATTRS, children: [], text: "" };
      parent.children.push(el);
      if (!empty) open.push(el);
    }
  }
  if (open.length > 1 || top.children.length !== 1) throw new SpreadsheetError("bad_xml");
  return top.children[0];
}
function readAttrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, name, a, b] of raw.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (!/^xmlns(:|$)/.test(name)) out.set(localName(name), readEntities(a ?? b));
  return out;
}

/** Every element of that name inside `el`, in the file's order; `own`: only its direct children. */
function find(el: El, name: string, out: El[] = []): El[] {
  for (const c of el.children) { if (c.name === name) out.push(c); find(c, name, out); }
  return out;
}
const own = (el: El, name: string) => el.children.filter((c) => c.name === name);
const textOf = (el: El | undefined): string => (el ? el.text + el.children.map(textOf).join("") : "");

// ---- XML ---------------------------------------------------------------------------------------------------------
function xmlRows(text: string): string[][] {
  const doc = parseXml(text);
  if (doc.name === "Workbook") return joinSheets(find(doc, "Worksheet").map(excelXmlRows));
  const entries = camtRows(doc);
  return entries.length ? entries : table(records(doc));
}

/** Bank statements in the ISO 20022 format (CAMT.052, .053, .054): for each account its number, its last closing balance and its entries. */
function camtRows(doc: El): string[][] {
  const accounts = new Map<string, { head: string[]; balances: Map<string, string>[]; entries: El[] }>();
  for (const s of ["Stmt", "Rpt", "Ntfctn"].flatMap((n) => find(doc, n))) {
    const head = ["Acct", ...own(s, "Acct").flatMap((a) => [...flatten(a).values()])], key = head.join("\n");
    const account = accounts.get(key) ?? { head, balances: [], entries: [] };
    account.balances.push(...own(s, "Bal").map(flatten).filter((b) => b.get("Tp/CdOrPrtry/Cd") === "CLBD"));
    account.entries.push(...own(s, "Ntry"));
    accounts.set(key, account);
  }
  const day = (b: Map<string, string>) => b.get("Dt/Dt") ?? b.get("Dt/DtTm") ?? "";
  return [...accounts.values()].filter((a) => a.entries.length).flatMap(({ head, balances, entries }) => {
    const last = balances.reduce<Map<string, string> | null>((a, b) => (a && day(a) > day(b) ? a : b), null);
    return [head, ...(last ? [["Bal", ...last.values()]] : []), ...table(entries)];
  });
}

/** Any other XML: what repeats most beside each other are the records, together with the same elsewhere in the file (a second
 *  account). A record has three values or more (a day, an amount, a text), so a list of fees or rates isn't taken for them. */
function records(doc: El): El[] {
  const byPath = new Map<string, El[]>(), lists: { path: string; size: number; values: number }[] = [];
  const add = (map: Map<string, El[]>, key: string, el: El) => { const list = map.get(key); if (list) list.push(el); else map.set(key, [el]); };
  const walk = (el: El, path: string) => {
    const groups = new Map<string, El[]>();
    for (const c of el.children) add(groups, `${path}/${c.name}`, c);
    for (const [p, els] of groups) {
      lists.push({ path: p, size: els.length, values: flatten(els[0]).size });
      for (const e of els) { add(byPath, p, e); walk(e, p); }
    }
  };
  walk(doc, "");
  for (const least of [3, 2]) {
    const best = lists.filter((l) => l.values >= least).reduce((a, b) => (b.size > a.size ? b : a), { path: "", size: 0, values: 0 });
    if (best.size) return byPath.get(best.path) ?? [];
  }
  return [];
}

/** One row per record, under the names of all their fields. */
function table(els: El[]): string[][] {
  const rows = els.map(flatten), cols = [...new Set(rows.flatMap((r) => [...r.keys()]))];
  return rows.length ? [cols, ...rows.map((r) => cols.map((c) => r.get(c) ?? ""))] : [];
}

/** A record's values and attributes by path ("Amt", "Amt/@Ccy", "Cdtr/Nm"). A field that repeats is one cell: "a; b". */
function flatten(el: El): Map<string, string> {
  const out = new Map<string, string>();
  const put = (key: string, value: string) => { const v = value.trim(); if (v) out.set(key, out.has(key) ? `${out.get(key)}; ${v}` : v); };
  const walk = (e: El, path: string) => {
    put(path || e.name, e.text);
    for (const [name, value] of e.attrs) put(path ? `${path}/@${name}` : `@${name}`, value);
    for (const c of e.children) walk(c, path ? `${path}/${c.name}` : c.name);
  };
  walk(el, "");
  return out;
}

/** A sheet of an "XML Spreadsheet 2003". A cell names its column (ss:Index) only after a gap. */
function excelXmlRows(sheet: El): string[][] {
  return find(sheet, "Row").map((row) => {
    const out: string[] = [];
    let next = 1;
    for (const c of own(row, "Cell")) {
      const at = Number(c.attrs.get("Index") ?? next), data = own(c, "Data")[0], type = data?.attrs.get("Type"), text = textOf(data);
      out[at - 1] = type === "DateTime" ? shownDay(text) : type === "Number" ? shownNumber(text) : text;
      next = at + 1 + Number(c.attrs.get("MergeAcross") ?? 0);
    }
    return out;
  });
}

// ---- "Excel" that is really an HTML table ----------------------------------------------------------------------
function htmlTableRows(text: string): string[][] {
  const doc = new DOMParser().parseFromString(text, "text/html");
  return joinSheets(Array.from(doc.querySelectorAll("table")).map((table) => Array.from(table.rows).map((tr) => Array.from(tr.cells).map((td) => td.textContent ?? ""))));
}

// ---- .xlsx -------------------------------------------------------------------------------------------------------
async function xlsxRows(bytes: Uint8Array): Promise<string[][]> {
  const zip = readZip(bytes);
  const read = async (path: string) => { const e = zip.get(path); return e ? parseXml(await e()) : null; };
  // The workbook lists the sheets in order, its relationships name their files; without them, every sheet file there is.
  const book = await read("xl/workbook.xml"), rels = await read("xl/_rels/workbook.xml.rels");
  const files = new Map((rels ? find(rels, "Relationship") : []).map((r) => {
    const target = r.attrs.get("Target") ?? "";
    return [r.attrs.get("Id"), target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`];
  }));
  const listed = (book ? find(book, "sheet") : []).map((s) => ({ path: files.get(s.attrs.get("id")) ?? "", hidden: /hidden/i.test(s.attrs.get("state") ?? "") })).filter((s) => zip.has(s.path));
  const visible = listed.filter((s) => !s.hidden);
  const paths = (visible.length ? visible : listed).map((s) => s.path);
  if (!paths.length) paths.push(...[...zip.keys()].filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort());

  const strings = await read("xl/sharedStrings.xml");
  const shared = (strings ? find(strings, "si") : []).map((si) => find(si, "t").map((t) => t.text).join(""));
  const dates = dateStyles(await read("xl/styles.xml"));
  const from1904 = /^(1|true|on)$/i.test((book && find(book, "workbookPr")[0]?.attrs.get("date1904")) ?? "");
  const value = (c: El): string => {
    const type = c.attrs.get("t"), v = own(c, "v")[0]?.text ?? "";
    if (type === "s") return shared[Number(v)] ?? "";
    if (type === "inlineStr") return find(c, "t").map((t) => t.text).join("");
    if (type === "b") return v === "1" ? "TRUE" : "FALSE";
    if (type === "d") return shownDay(v);
    if (type === "str" || type === "e" || v === "") return v;
    return dates.has(Number(c.attrs.get("s") ?? -1)) ? excelDate(Number(v), from1904) : shownNumber(v);
  };

  const sheets: string[][][] = [];
  for (const path of paths) {
    const sheet = await read(path);
    sheets.push((sheet ? find(sheet, "row") : []).map((row) => {
      const out: string[] = [];
      for (const c of own(row, "c")) { const ref = c.attrs.get("r"); out[ref ? colIndex(ref) : out.length] = value(c); }
      return out;
    }));
  }
  return joinSheets(sheets);
}

const colIndex = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "A")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** Excel's serial day as YYYY-MM-DD, with the time when there is one; less than a day is only a time. The count starts in 1900 (its
 *  leap-year quirk included), or in 1904 in files that began in Excel on an old Mac. */
function excelDate(serial: number, from1904: boolean): string {
  if (!(serial >= 0 && serial < 2958466)) return String(serial); // no day Excel could show
  const iso = new Date(Math.round((serial - 25569 + (from1904 ? 1462 : 0)) * 86400000)).toISOString();
  return serial < 1 ? iso.slice(11, 16) : shownDay(iso);
}

/** Indexes of cell styles that show a date: the built-in date formats, or a custom format with d/m/y in it. */
function dateStyles(styles: El | null): Set<number> {
  const out = new Set<number>();
  if (!styles) return out;
  const custom = new Map(find(styles, "numFmt").map((f) => [Number(f.attrs.get("numFmtId")), f.attrs.get("formatCode") ?? ""]));
  // Without what a format only shows: "text", [colours and currencies], and the character after \ _ or *
  const isDate = (id: number) => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36)
    || /[dy]|(^|[^h])m/i.test((custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|[\\_*]./g, ""));
  const formats = find(styles, "cellXfs")[0];
  (formats ? own(formats, "xf") : []).forEach((xf, i) => {
    const id = Number(xf.attrs.get("numFmtId") ?? 0);
    if (id && isDate(id)) out.add(i);
  });
  return out;
}

// ---- A small ZIP reader (central directory; stored or deflated entries) -----------------------------------------
function readZip(b: Uint8Array): Map<string, () => Promise<string>> {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new SpreadsheetError("bad_xlsx");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries = new Map<string, () => Promise<string>>();
  const utf8 = new TextDecoder("utf-8");
  for (let n = 0; n < count && view.getUint32(p, true) === 0x02014b50; n++) {
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true), extraLen = view.getUint16(p + 30, true), commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = utf8.decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    entries.set(name, async () => {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = b.slice(start, start + size);
      if (method === 0) return utf8.decode(data);
      if (method !== 8 || typeof DecompressionStream === "undefined") throw new SpreadsheetError("bad_xlsx");
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return utf8.decode(await new Response(stream).arrayBuffer());
    });
  }
  return entries;
}
