/**
 * Masks personal identifiers in text before it goes to the user's AI provider: IBANs (country + last 4, like
 * api.short_iban: "BG…5501"), card numbers (last 4), email addresses, phone numbers and the Bulgarian personal number
 * (EGN). Amounts, dates and reference numbers have to survive, in every language's way of writing them: an IBAN needs
 * its country's length and a valid check, a card the Luhn check, an EGN a real date and its check digit, and a phone
 * number a real country code with that country's length, the form of a mobile number, or a word like "tel" before it.
 * Photos cannot be masked.
 */

function mod97(iban: string): boolean {
  const s = iban.slice(4) + iban.slice(0, 4);
  let r = 0;
  for (const ch of s) {
    const v = ch >= "A" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) r = (r * 10 + Number(d)) % 97;
  }
  return r === 1;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** "AD24 AT20" → { AD: [24, 24], … }; "359:11-12" → { 359: [11, 12] }. */
const table = (text: string, entry: RegExp) => Object.fromEntries(
  Array.from(text.matchAll(entry), ([, k, min, max]) => [k, [Number(min), Number(max ?? min)] as const]));

const IBAN_LENGTH = table(
  "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 " +
  "GE22 GI23 GL18 GR27 GT28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 " +
  "MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 " +
  "VA22 VG24 XK20", /([A-Z]{2})(\d+)()/g);
/** One space or dash may stand between any two characters, and the text of a PDF can run on into the next word. */
const IBAN_RE = /(?<!\d)[A-Z]{2}\d{2}(?:[ \u00a0\u202f-]?[A-Z0-9]){11,30}/gi;

function maskIbans(text: string): string {
  let out = "", from = 0;
  IBAN_RE.lastIndex = 0;
  for (let m = IBAN_RE.exec(text); m; m = IBAN_RE.exec(text)) {
    const n = IBAN_LENGTH[m[0].slice(0, 2).toUpperCase()]?.[0] ?? 0;
    const iban = m[0].replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, n);
    if (!n || iban.length < n || !mod97(iban)) { IBAN_RE.lastIndex = m.index + 1; continue; }
    let end = m.index;
    for (let left = n; left > 0; end++) if (/[A-Z0-9]/i.test(text[end])) left--;
    out += `${text.slice(from, m.index)}${iban.slice(0, 2)}…${iban.slice(-4)}`;
    from = IBAN_RE.lastIndex = end;
  }
  return out + text.slice(from);
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** "3," before digits is a number with decimals (a quantity of a coin); "2026-12-01," is the column before. */
const WHOLE_PART = "(?<!\\d[-./,]|\\d)\\d+,";
/** Written together or in groups. */
const CARD_RE = new RegExp(`(?<![\\d*]|\\d[.-]|${WHOLE_PART})(?:[2-69]\\d{12,18}|[2-69]\\d{3}([ \\u00a0\\u202f-])\\d{4}\\1\\d{4}\\1\\d{1,7}|3\\d{3}([ \\u00a0\\u202f-])\\d{6}\\2\\d{5})(?!\\d|\\.\\d)`, "g");
const EGN_RE = new RegExp(`(?<![\\p{L}\\d]|\\d\\.|${WHOLE_PART})\\d{10}(?!\\d|\\.\\d)`, "gu");
const AFTER_EGN = /(?<=(?:ЕГН|ЛНЧ|EGN)[\s:№#.-]{0,4})\d{10}(?!\d)/gi;

/** Year, month (+20 before 1900, +40 from 2000) and day of birth, then a check digit. */
function isEgn(d: string): boolean {
  const n = Array.from(d, Number);
  const month = n[2] * 10 + n[3], m = month % 20 || 20, century = month > 40 ? 2000 : month > 20 ? 1800 : 1900;
  const day = n[4] * 10 + n[5], date = new Date(Date.UTC(century + n[0] * 10 + n[1], m - 1, day));
  if (month > 52 || m > 12 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== day) return false;
  return ([2, 4, 8, 5, 10, 9, 7, 3, 6].reduce((sum, w, i) => sum + w * n[i], 0) % 11) % 10 === n[9];
}

// --- Phone numbers ----------------------------------------------------------------------------------------------

/** Digits of a phone number with its country code; every other real code has 11 to 15. */
const PHONE_LENGTH = table(
  "1:11 7:11 30:12 31:11 32:10-11 33:11 34:11 36:10-11 39:9-13 40:11 41:11 43:9-14 44:11-12 45:10 46:9-12 47:10 48:11 49:9-14 90:12 " +
  "350:11 351:12 352:9-12 353:10-12 354:10 355:11-12 356:11 357:11 358:9-13 359:11-12 370:11 371:11 372:10-11 373:11 375:12 376:9 377:11-12 " +
  "380:12 381:11-12 382:11 383:11-12 385:11-12 386:11 387:11-12 389:11 420:12 421:12 423:10", /(\d+):(\d+)(?:-(\d+))?/g);
const COUNTRY_CODE = /^(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|2[1-69]\d|3[578]\d|42\d|50\d|59\d|6[789]\d|8[058]\d|9[679]\d)/;
const PHONE_WORD = /(?<!\p{L})(?:тел(?:ефон)?|моб(?:илен)?|факс|gsm|tel(?:[eé]f(?:on|ono|onnummer))?|telephone|tél(?:éphone)?|phone|mobile?|handy|cellulare|fax)(?!\p{L})[\s:.№#]{0,4}$/iu;

const GAP = "[ \\u00a0\\u202f\\u2009]";
/** An amount with decimals: 1,234.56 · 1.234,56 · 1 234,56 · 1'234.56 · 1234.56 (and a coin's 0.00012345). */
const AMOUNT = `(?:\\d{1,3}(?:(?:${GAP}\\d{3})+[.,]|(?:,\\d{3})+\\.|(?:\\.\\d{3})+,|(?:['’]\\d{3})+[.,])|\\d+[.,])\\d+(?![.,]?\\d)`;
const DATE = "(?:\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}|\\d{1,2}[-./]\\d{1,2}[-./](?:\\d{4}|\\d{2}))(?![-./]?\\d)";
/** Copied whole, so that nothing inside is taken for a phone number: "5 000.00", "+2 500.00", "15.12.2026". */
const KEEP = new RegExp(`[+]?(?:${DATE}|${AMOUNT}|\\d+)`, "y");
const AMOUNT_OR_DATE = new RegExp(`${DATE}|${AMOUNT}`, "y");
const DIGITS = /\d+/y;
const BETWEEN = new RegExp(`${GAP}?\\(0\\)${GAP}?|[ \\u00a0\\u202f\\u2009./()-]{1,3}(?=\\d)`, "y");
const DECIMALS = /[.,]\d{1,2}(?![.,]?\d)/y;

const at = (re: RegExp, text: string, i: number) => { re.lastIndex = i; return re.exec(text)?.[0] ?? ""; };

const INSIDE = new RegExp(`(?:[\\p{L}\\d+*]|\\d[.'’-]|${WHOLE_PART})$`, "u");

/** Where a phone number that starts at `i` ends: whole groups of digits, `min` to `max` in all. 0: it isn't one. */
function digitsEnd(text: string, i: number, min: number, max: number): number {
  let n = 0, end = 0, gap = "";
  for (;;) {
    const group = at(DIGITS, text, i);
    // The next column begins: a date, an amount, or the whole part of one ("+49 500.00"; but not "01.23.45.67.89").
    const next = at(AMOUNT_OR_DATE, text, i);
    if (!group || (next && (n >= min || /^[\d-./]+$/.test(next.replace(/[.,]\d+$/, "")) && next.length > group.length && !gap.includes(".")))) break;
    if (at(DECIMALS, text, i + group.length) && !gap.includes(".")) break;
    n += group.length;
    i += group.length;
    if (n > max) break;
    if (n >= min) end = i;
    gap = at(BETWEEN, text, i);
    if (!gap) break;
    i += gap.length;
  }
  return end;
}

/** The end of the phone number at this place, or 0. */
function phoneEnd(text: string, i: number): number {
  const before = text.slice(Math.max(0, i - 24), i);
  if (INSIDE.test(before)) return 0; // of a reference or a number
  const prefix = /^(?:\+ ?|00[ \u00a0]?)(?=[1-9])/.exec(text.slice(i, i + 4))?.[0];
  if (prefix) {
    const start = i + prefix.length;
    const code = COUNTRY_CODE.exec(text.slice(start, start + 3))?.[0];
    if (!code) return 0;
    const [min, max] = PHONE_LENGTH[code] ?? [11, 15];
    return digitsEnd(text, start, min, prefix.startsWith("+") ? max : Math.min(max, 13));
  }
  // French pairs, and mobile numbers as Bulgaria and Romania write them.
  const pairs = at(/0[1-9]([ .\u00a0-])\d{2}(?:\1\d{2}){3}(?![.,]?\d|\1\d{2}(?![.,]?\d))/y, text, i);
  if (pairs) return i + pairs.length;
  const mobile = /^0[7-9]\d/.test(text.slice(i, i + 3)) ? digitsEnd(text, i, 10, 10) || i + at(/0[7-9]\d([ -])(?:\d{3}\1\d{3}|\d{2}\1\d{2}\1\d{2})(?![\w]|[.,]\d)/y, text, i).length : i;
  if (mobile > i) return mobile;
  return PHONE_WORD.test(before) ? digitsEnd(text, i, at(DIGITS, text, i).length >= 6 ? 6 : 8, 14) : 0;
}

function maskPhones(text: string): string {
  let out = "", from = 0;
  const number = /[+\d]/g;
  for (let m = number.exec(text); m; m = number.exec(text)) {
    const end = phoneEnd(text, m.index);
    if (end) {
      out += `${text.slice(from, m.index)}[phone]`;
      from = end;
    }
    number.lastIndex = end || m.index + (at(KEEP, text, m.index).length || 1);
  }
  return out + text.slice(from);
}

export function redact(text: string): string {
  if (!text) return text;
  return maskPhones(maskIbans(text.replace(EMAIL_RE, "[email]"))
    .replace(CARD_RE, (m) => { const d = m.replace(/\D/g, ""); return d.length <= 19 && luhn(d) ? `****${d.slice(-4)}` : m; })
    .replace(AFTER_EGN, "[personal number]")
    .replace(EGN_RE, (m) => (isEgn(m) ? "[personal number]" : m)));
}

/** A provider's or bank's message for the log and the screen: one line, masked, at most 200 characters. */
export function shortNote(text: string, max = 200): string {
  return redact(text.replace(/\s+/g, " ").trim()).slice(0, max);
}
