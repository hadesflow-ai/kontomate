/** What the page in the app's window may do. Apart from main.ts, so that the tests can run it. */
import type { Session } from "electron";

/** Compared by exact origin: a prefix test would let http://127.0.0.1:5000 match http://127.0.0.1:50001. */
export function isApp(url: string, origin: string): boolean {
  try { return new URL(url).origin === origin; } catch { return false; }
}

/** The address of a link for the user's browser, or null: only https (a bank's consent page), no files and no other programs. */
export function externalLink(url: string): string | null {
  try {
    const link = new URL(url);
    return link.protocol === "https:" ? link.href : null;
  } catch { return null; }
}

/**
 * The Copy buttons write to the clipboard. The page needs nothing else: no camera, microphone, location or devices, and
 * desktop notifications come from the main process. Without the check handler Electron would answer "granted" to a page
 * that only looks whether it has a permission.
 */
export function limitPermissions(session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">, origin: string): void {
  const allowed = (permission: string, from: string) => permission === "clipboard-sanitized-write" && isApp(from, origin);
  session.setPermissionRequestHandler((_page, permission, answer, details) => answer(allowed(permission, details.requestingUrl)));
  session.setPermissionCheckHandler((_page, permission, from) => allowed(permission, from));
}
