/**
 * Masks personal identifiers in text before it goes to the user's AI provider: IBANs (country + last 4, like
 * api.short_iban: "BG…5501"), card numbers (last 4), email addresses and phone numbers. Deliberately narrow so
 * amounts, dates and reference numbers survive: an IBAN needs its format and a valid check, a card needs 13–19
 * digits and the Luhn check, a phone needs a "+" or "00" prefix (or a formatted Bulgarian mobile number).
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

const IBAN_RE = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{1,4}){2,9}(?![A-Za-z0-9])/g;

function maskIban(match: string): string {
  // Greedy match may have swallowed following words ("… 5501 TRANSFER"): try shorter and shorter endings.
  const tokens = match.split(" ");
  for (let n = tokens.length; n >= 1; n--) {
    const head = tokens.slice(0, n).join("");
    const compact = head;
    if (compact.length >= 15 && compact.length <= 34 && mod97(compact)) {
      const rest = tokens.slice(n).join(" ");
      return `${compact.slice(0, 2)}…${compact.slice(-4)}${rest ? " " + rest : ""}`;
    }
  }
  return match;
}

const CARD_RE = /(?<![\d.,-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{5})(?![\d]|[.,]\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE_INTL_RE = /(?<![\w+])(?:\+|00)\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}(?!\d)/g;
const PHONE_BG_RE = /(?<![\w.,+-])0[87-9]\d(?:[ -]\d{3}[ -]\d{3}|[ -]\d{2}[ -]\d{2}[ -]\d{2})(?![\w])/g;

export function redact(text: string): string {
  if (!text) return text;
  let t = text.replace(EMAIL_RE, "[email]");
  t = t.replace(IBAN_RE, maskIban);
  t = t.replace(CARD_RE, (m) => {
    const d = m.replace(/\D/g, "");
    return d.length >= 13 && d.length <= 19 && luhn(d) ? `****${d.slice(-4)}` : m;
  });
  t = t.replace(PHONE_INTL_RE, (m) => (m.replace(/\D/g, "").length >= 8 ? "[phone]" : m));
  t = t.replace(PHONE_BG_RE, "[phone]");
  return t;
}
