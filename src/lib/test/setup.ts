/** What the tests of the browser helpers share: the checks, the app's languages, and a document for the i18n module. */
import { activate, LANGUAGES, type Lang } from "@/i18n";
import { check as serverCheck, done } from "../../../server/test/harness";

(globalThis as Record<string, unknown>).document ??= { documentElement: {} };

/** `detail` is printed when the check fails. */
export const check = (name: string, ok: boolean, detail: unknown = "") => serverCheck(name, ok, detail);

/** Runs a test in each of the app's languages. */
export async function inEveryLanguage(run: (lang: Lang) => void | Promise<void>): Promise<void> {
  for (const { code } of LANGUAGES) {
    await activate(code);
    await run(code);
  }
}
export { activate, done };
