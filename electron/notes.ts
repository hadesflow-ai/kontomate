/**
 * What a desktop notification says. Anyone near the screen can read it, also over a locked app, and the system keeps it
 * in a list. So while the app is locked or amounts are hidden it only says that there is something new.
 *
 * Only the page knows whether amounts are hidden (src/lib/privacy.tsx), so its window is asked. Without an answer (no
 * window, still loading) they count as hidden.
 */
import { startText, type Lang } from "../server/start-texts";

export interface Note { title: string; body: string; link: string | null }
interface Page { executeJavaScript(code: string): Promise<unknown> }

export async function notesToShow(items: Note[], { locked, page, lang, patienceMs = 3_000 }: { locked: boolean; page?: Page; lang: Lang; patienceMs?: number }): Promise<Note[]> {
  if (!items.length || (!locked && page && await showsAmounts(page, patienceMs))) return items;
  return [{ title: "KontoMate", body: startText(lang, "something_new"), link: "/alerts" }];
}

async function showsAmounts(page: Page, patienceMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((r) => { timer = setTimeout(r, patienceMs); });
  try {
    return await Promise.race([page.executeJavaScript(`localStorage.getItem("kontomate-hide-values") === "1"`), late]) === false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
