/** IBANs as this app keeps them: the country and the last 4 characters, "BG…5501" (api.short_iban does the same). */

const compact = (v?: string | null) => (v ?? "").replace(/[\s-]/g, "").toUpperCase();
/** A bank may hide the middle: "BG80********5501", "BG80UBBSXXXXXXXX5501". */
const isMasked = (x: string) => /[*•…]|X{4}/.test(x);

/** "BG80 UBBS 8888 1000 0055 01", or a form already short or masked → "BG…5501"; null when it isn't an IBAN. */
export function shortIban(v?: string | null): string | null {
  const x = compact(v);
  return /^[A-Z]{2}(\d{2}|[*•X]{2}|…)[A-Z0-9*•]{0,26}[A-Z0-9]{4}$/.test(x) && (x.includes("…") || x.length >= 12) ? `${x.slice(0, 2)}…${x.slice(-4)}` : null;
}

/** The same account, as far as both sides tell: two full IBANs exactly, else by country and last 4. */
export function sameIban(a?: string | null, b?: string | null): boolean {
  const x = compact(a), y = compact(b);
  const sx = shortIban(x), sy = shortIban(y);
  if (!sx || !sy) return false;
  return isMasked(x) || isMasked(y) ? sx === sy : x === y;
}

/** Text without full IBANs (written together or in groups of 4): "Savings BG80 UBBS 8888 1000 0055 01" → "Savings BG…5501". */
export function hideIbans(text: string): string {
  return text.replace(/(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?:[A-Za-z0-9]{8,30}|(?: [A-Za-z0-9]{4}){2,7}(?: [A-Za-z0-9]{1,3})?)(?![A-Za-z0-9])/g,
    (m) => (m.replace(/\D/g, "").length >= 10 ? shortIban(m) ?? m : m));
}
