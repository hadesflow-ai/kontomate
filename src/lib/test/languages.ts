/** Runs a test in each of the app's languages (the i18n module only needs a document to exist). */
import { activate, LANGUAGES, type Lang } from "@/i18n";

(globalThis as Record<string, unknown>).document ??= { documentElement: {} };

export async function inEveryLanguage(run: (lang: Lang) => void | Promise<void>): Promise<void> {
  for (const { code } of LANGUAGES) {
    await activate(code);
    await run(code);
  }
}
export { activate };
