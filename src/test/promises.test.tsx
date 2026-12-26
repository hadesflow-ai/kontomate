// What KontoMate says about the user's data, in every language: no promise without its exception, and help articles that
// name the places in Settings as Settings does.
import fs from "node:fs";
import { LANGUAGES, t, type Lang, type MessageKey } from "@/i18n";
import { check, done, inEveryLanguage } from "@/lib/test/setup";
import { SETTINGS_SECTIONS } from "@/lib/settings-sections";

type Article = { slug: string; text: Record<Lang, { title: string; body: string }> };
const articles = JSON.parse(fs.readFileSync("db/help-articles.json", "utf8")) as Article[];
const body = (slug: string, lang: Lang) => articles.find((a) => a.slug === slug)!.text[lang].body;

/** "Encrypted", as said of keys, and "not encrypted". */
const WORDS: Record<Lang, [RegExp, RegExp]> = {
  en: [/\bencrypted/i, /unencrypted|not encrypted/i], bg: [/(?<!не)криптиран/i, /некриптиран|не са криптирани/i],
  de: [/(?<!un)verschlüsselt/i, /unverschlüsselt|nicht verschlüsselt/i], es: [/(?<!sin )cifrad/i, /sin cifrar|no están cifradas/i],
  fr: [/(?<!non )chiffrée/i, /non chiffrée|pas chiffrées/i], it: [/(?<!non )cifrat/i, /non cifrat|non sono cifrate/i],
  pl: [/(?<!nie)zaszyfrowan/i, /niezaszyfrowane|bez szyfrowania|nie są szyfrowane/i], ro: [/(?<!ne)criptat/i, /necriptat|nu sunt criptate/i],
};

await inEveryLanguage((lang) => {
  const [encrypted, plain] = WORDS[lang];
  const settings = `${t("nav.settings")} → `;
  const sections = SETTINGS_SECTIONS.map((s) => t(s.title));

  const keys = ["safety.keysText", "ai.plainStorage", "connections.keysLocalPlain"] as MessageKey[];
  check(`${lang}: says that keys are not encrypted without a key store`, keys.every((k) => plain.test(t(k))) && plain.test(body("security", lang)), keys.map((k) => t(k)));
  const promises = [t("connections.keyText"), t("connections.keyTextUnchecked"), body("platforms", lang)];
  check(`${lang}: promises no encryption where a key is added`, !promises.some((x) => encrypted.test(x)), promises);

  const english = articles.map((a) => a.text.en.body.split("Settings → ").length);
  const lost = articles.filter((a, i) => a.text[lang].body.split(settings).length !== english[i]).map((a) => a.slug);
  const wrong = articles.flatMap((a) => a.text[lang].body.split(settings).slice(1).map((x) => x.slice(0, 40))).filter((x) => !sections.some((s) => x.startsWith(s)));
  check(`${lang}: help articles name the page and its sections as the app does`, !lost.length && !wrong.length, { lost, wrong });
  check(`${lang}: exporting is one JSON file, and reading a file always needs AI`, !body("privacy-data", lang).includes("CSV") && !/CSV, Excel/.test(body("import-problems", lang)), body("import-problems", lang).slice(0, 160));
  const report = `${t("reports.emptyText")} ${t("settings.monthlyReportText")} ${body("alerts-notifications", lang)}`;
  check(`${lang}: the monthly report needs no AI, and has no fixed day`, !/\b(AI|KI|IA)\b/.test(t("reports.emptyText")) && !/1st|1-во|am 1\.|día 1|1er|giorno 1|1\. dnia|pe 1/.test(report), report);
});
check("all languages were checked", LANGUAGES.length === 8);
done();
