/**
 * What's new: the release notes shown in the app (page /releases). Newest first. Add an entry with every release
 * users notice: the version from package.json, the date, and short items in all 8 languages.
 * The page also shows the exact build (ddmmyyyyhhmm) from vite.config.ts.
 */
import type { Lang } from "@/i18n";

export type ReleaseKind = "new" | "improved" | "fixed";
export interface ReleaseItem { kind: ReleaseKind; text: Record<Lang, string> }
export interface Release { version: string; date: string; items: ReleaseItem[] }

export const RELEASES: Release[] = [
  {
    version: "0.1.2",
    date: "2026-12-22",
    items: [
      {
        kind: "fixed",
        text: {
          en: "The net-worth chart shows today's real total right after an import or sync, instead of dropping to zero.",
          bg: "Графиката на нетната стойност показва днешната реална сума веднага след импорт или синхронизация, вместо да пада до нула.",
          de: "Das Vermögensdiagramm zeigt nach einem Import oder Abgleich sofort den echten heutigen Stand, statt auf null zu fallen.",
          es: "El gráfico del patrimonio muestra el total real de hoy justo después de importar o sincronizar, en vez de caer a cero.",
          fr: "Le graphique du patrimoine affiche le vrai total du jour juste après un import ou une synchronisation, au lieu de tomber à zéro.",
          it: "Il grafico del patrimonio mostra il totale reale di oggi subito dopo un'importazione o una sincronizzazione, invece di scendere a zero.",
          pl: "Wykres majątku pokazuje dzisiejszą prawdziwą sumę zaraz po imporcie lub synchronizacji, zamiast spadać do zera.",
          ro: "Graficul averii nete arată totalul real de azi imediat după un import sau o sincronizare, în loc să scadă la zero.",
        },
      },
      {
        kind: "fixed",
        text: {
          en: "No more empty monthly report for a month without any data.",
          bg: "Вече няма празен месечен отчет за месец без данни.",
          de: "Kein leerer Monatsbericht mehr für einen Monat ohne Daten.",
          es: "Ya no hay un informe mensual vacío para un mes sin datos.",
          fr: "Plus de rapport mensuel vide pour un mois sans données.",
          it: "Niente più report mensile vuoto per un mese senza dati.",
          pl: "Koniec z pustym raportem miesięcznym za miesiąc bez danych.",
          ro: "Nu mai apare un raport lunar gol pentru o lună fără date.",
        },
      },
      {
        kind: "improved",
        text: {
          en: "Clearer first steps: the guide says when reading a file needs AI, the assistant waits until AI is set up, and the menu shows only what you track.",
          bg: "По-ясни първи стъпки: ръководството казва кога четенето на файл изисква AI, асистентът чака, докато AI е настроен, а менюто показва само това, което следите.",
          de: "Klarere erste Schritte: Die Anleitung sagt, wann das Lesen einer Datei KI braucht, der Assistent wartet, bis KI eingerichtet ist, und das Menü zeigt nur, was du verfolgst.",
          es: "Primeros pasos más claros: la guía indica cuándo leer un archivo necesita IA, el asistente espera a que la IA esté configurada y el menú muestra solo lo que sigues.",
          fr: "Premiers pas plus clairs : le guide indique quand la lecture d'un fichier nécessite l'IA, l'assistant attend que l'IA soit configurée et le menu n'affiche que ce que vous suivez.",
          it: "Primi passi più chiari: la guida dice quando leggere un file richiede l'IA, l'assistente aspetta che l'IA sia configurata e il menu mostra solo ciò che segui.",
          pl: "Jaśniejsze pierwsze kroki: przewodnik mówi, kiedy odczyt pliku wymaga AI, asystent czeka na konfigurację AI, a menu pokazuje tylko to, co śledzisz.",
          ro: "Primi pași mai clari: ghidul spune când citirea unui fișier are nevoie de AI, asistentul așteaptă până e configurat AI, iar meniul arată doar ce urmărești.",
        },
      },
      {
        kind: "improved",
        text: {
          en: "Before anything goes to your AI provider, IBANs, card numbers, e-mails and phone numbers are masked.",
          bg: "Преди нещо да отиде при вашия AI доставчик, IBAN, номерата на карти, имейлите и телефоните се скриват.",
          de: "Bevor etwas an deinen KI-Anbieter geht, werden IBANs, Kartennummern, E-Mail-Adressen und Telefonnummern unkenntlich gemacht.",
          es: "Antes de enviar algo a tu proveedor de IA, se ocultan los IBAN, números de tarjeta, correos y teléfonos.",
          fr: "Avant tout envoi à votre fournisseur d'IA, les IBAN, numéros de carte, e-mails et numéros de téléphone sont masqués.",
          it: "Prima che qualcosa vada al tuo fornitore di IA, IBAN, numeri di carta, e-mail e numeri di telefono vengono mascherati.",
          pl: "Zanim cokolwiek trafi do twojego dostawcy AI, numery IBAN, kart, adresy e-mail i telefony są maskowane.",
          ro: "Înainte ca ceva să ajungă la furnizorul tău de AI, IBAN-urile, numerele de card, e-mailurile și telefoanele sunt mascate.",
        },
      },
    ],
  },
  {
    version: "0.1.1",
    date: "2026-12-16",
    items: [
      { kind: "improved", text: {
        en: "Delete all data now makes a backup first, which Restore can bring back, and with the app lock on it also asks for its password.",
        bg: "Изтриването на всички данни вече първо прави резервно копие, което Възстанови може да върне, а при включено заключване иска и паролата му.",
        de: "Alle Daten löschen erstellt jetzt zuerst eine Sicherung, die Wiederherstellen zurückholen kann, und fragt bei aktiver App-Sperre auch nach deren Passwort.",
        es: "Borrar todos los datos ahora hace primero una copia de seguridad, que Restaurar puede recuperar, y con el bloqueo de la app activado también pide su contraseña.",
        fr: "Supprimer toutes les données fait désormais d'abord une sauvegarde, que Restaurer peut ramener, et demande aussi le mot de passe du verrouillage s'il est activé.",
        it: "Cancella tutti i dati ora fa prima un backup, che Ripristina può riportare, e con il blocco dell'app attivo chiede anche la sua password.",
        pl: "Usuwanie wszystkich danych najpierw tworzy kopię zapasową, którą Przywróć może odzyskać, a przy włączonej blokadzie aplikacji pyta też o jej hasło.",
        ro: "Ștergerea tuturor datelor face acum mai întâi o copie de rezervă, pe care Restaurează o poate aduce înapoi, iar cu blocarea aplicației activă cere și parola ei.",
      } },
      { kind: "improved", text: {
        en: "Moving your data into a OneDrive, Dropbox, Google Drive or iCloud folder now asks again first: your whole financial history would also be stored in that cloud.",
        bg: "Преместването на данните в папка на OneDrive, Dropbox, Google Drive или iCloud вече първо пита още веднъж: цялата ви финансова история би се пазила и в този облак.",
        de: "Das Verschieben Ihrer Daten in einen OneDrive-, Dropbox-, Google-Drive- oder iCloud-Ordner fragt jetzt zuerst nach: Ihre ganze Finanzhistorie läge dann auch in dieser Cloud.",
        es: "Mover sus datos a una carpeta de OneDrive, Dropbox, Google Drive o iCloud ahora pregunta antes otra vez: todo su historial financiero quedaría también en esa nube.",
        fr: "Déplacer vos données dans un dossier OneDrive, Dropbox, Google Drive ou iCloud demande désormais une confirmation : tout votre historique financier serait aussi stocké dans ce cloud.",
        it: "Spostare i tuoi dati in una cartella OneDrive, Dropbox, Google Drive o iCloud ora chiede prima conferma: tutta la tua storia finanziaria finirebbe anche in quel cloud.",
        pl: "Przeniesienie danych do folderu OneDrive, Dropbox, Google Drive lub iCloud najpierw pyta jeszcze raz: cała Twoja historia finansowa trafiłaby też do tej chmury.",
        ro: "Mutarea datelor într-un folder OneDrive, Dropbox, Google Drive sau iCloud cere acum mai întâi o confirmare: tot istoricul dumneavoastră financiar ar fi păstrat și în acel cloud.",
      } },
      { kind: "fixed", text: {
        en: "Trading 212 and eToro don't show a key's rights, so KontoMate can't refuse a key that can trade there. The key dialog and the help now say so: create those keys read-only.",
        bg: "Trading 212 и eToro не показват правата на ключа, затова KontoMate не може да откаже ключ, който може да търгува там. Прозорецът за ключа и помощта вече го казват: създайте тези ключове само за четене.",
        de: "Trading 212 und eToro zeigen die Rechte eines Schlüssels nicht, daher kann KontoMate dort einen handelsfähigen Schlüssel nicht ablehnen. Der Schlüssel-Dialog und die Hilfe sagen das jetzt: Erstellen Sie diese Schlüssel nur mit Leserechten.",
        es: "Trading 212 y eToro no muestran los permisos de una clave, así que KontoMate no puede rechazar allí una clave que pueda operar. El diálogo de la clave y la ayuda ahora lo dicen: cree esas claves de solo lectura.",
        fr: "Trading 212 et eToro n'indiquent pas les droits d'une clé, KontoMate ne peut donc pas y refuser une clé capable de négocier. La fenêtre de la clé et l'aide le disent désormais : créez ces clés en lecture seule.",
        it: "Trading 212 ed eToro non mostrano i permessi di una chiave, quindi KontoMate non può rifiutare lì una chiave che può fare trading. La finestra della chiave e la guida ora lo dicono: crea queste chiavi in sola lettura.",
        pl: "Trading 212 i eToro nie pokazują uprawnień klucza, więc KontoMate nie może tam odrzucić klucza, który może handlować. Okno klucza i pomoc teraz to mówią: utwórz te klucze tylko do odczytu.",
        ro: "Trading 212 și eToro nu arată drepturile unei chei, așa că KontoMate nu poate refuza acolo o cheie care poate tranzacționa. Fereastra cheii și ajutorul o spun acum: creați aceste chei doar pentru citire.",
      } },
      { kind: "improved", text: {
        en: "A custom AI address with plain http:// now works only on this computer or your home network; any other server needs https://, so your key and data travel encrypted.",
        bg: "Собствен AI адрес с обикновен http:// вече работи само на този компютър или в домашната ви мрежа; всеки друг сървър иска https://, за да пътуват ключът и данните ви криптирани.",
        de: "Eine eigene KI-Adresse mit einfachem http:// funktioniert jetzt nur auf diesem Computer oder in Ihrem Heimnetz; jeder andere Server braucht https://, damit Schlüssel und Daten verschlüsselt übertragen werden.",
        es: "Una dirección de IA propia con http:// sin cifrar ahora solo funciona en este ordenador o en su red doméstica; cualquier otro servidor necesita https://, para que su clave y sus datos viajen cifrados.",
        fr: "Une adresse d'IA personnalisée en http:// simple ne fonctionne plus que sur cet ordinateur ou votre réseau domestique ; tout autre serveur exige https://, pour que votre clé et vos données voyagent chiffrées.",
        it: "Un indirizzo IA personalizzato con semplice http:// ora funziona solo su questo computer o sulla rete di casa; qualsiasi altro server richiede https://, così chiave e dati viaggiano cifrati.",
        pl: "Własny adres AI ze zwykłym http:// działa teraz tylko na tym komputerze lub w sieci domowej; każdy inny serwer wymaga https://, aby klucz i dane były przesyłane w formie zaszyfrowanej.",
        ro: "O adresă AI proprie cu http:// simplu funcționează acum doar pe acest calculator sau în rețeaua de acasă; orice alt server cere https://, ca cheia și datele dumneavoastră să circule criptate.",
      } },
      { kind: "improved", text: {
        en: "Security updates: the app now runs on Electron 45 with a current Chromium, and every dependency is on a version without known vulnerabilities.",
        bg: "Обновления за сигурност: приложението вече работи с Electron 45 и актуален Chromium, а всички зависимости са на версии без известни уязвимости.",
        de: "Sicherheitsupdates: Die App läuft jetzt auf Electron 45 mit aktuellem Chromium, und alle Abhängigkeiten sind auf Versionen ohne bekannte Schwachstellen.",
        es: "Actualizaciones de seguridad: la app funciona ahora con Electron 45 y un Chromium actual, y todas las dependencias están en versiones sin vulnerabilidades conocidas.",
        fr: "Mises à jour de sécurité : l'application tourne désormais sur Electron 45 avec un Chromium à jour, et toutes les dépendances sont dans des versions sans vulnérabilité connue.",
        it: "Aggiornamenti di sicurezza: l'app ora gira su Electron 45 con un Chromium aggiornato, e tutte le dipendenze sono su versioni senza vulnerabilità note.",
        pl: "Aktualizacje bezpieczeństwa: aplikacja działa teraz na Electron 45 z aktualnym Chromium, a wszystkie zależności są w wersjach bez znanych luk.",
        ro: "Actualizări de securitate: aplicația rulează acum pe Electron 45 cu un Chromium actual, iar toate dependențele sunt la versiuni fără vulnerabilități cunoscute.",
      } },
    ],
  },
  {
    version: "0.1.0",
    date: "2026-12-15",
    items: [
      { kind: "new", text: {
        en: "KontoMate is now a free, open-source desktop app for Windows, macOS and Linux. It runs on your computer: no account, no server, no tracking.",
        bg: "KontoMate вече е безплатно приложение с отворен код за Windows, macOS и Linux. Работи на вашия компютър: без акаунт, без сървър, без проследяване.",
        de: "KontoMate ist jetzt eine kostenlose Open-Source-Desktop-App für Windows, macOS und Linux. Sie läuft auf Ihrem Computer: kein Konto, kein Server, kein Tracking.",
        es: "KontoMate es ahora una aplicación de escritorio gratuita y de código abierto para Windows, macOS y Linux. Funciona en su ordenador: sin cuenta, sin servidor, sin rastreo.",
        fr: "KontoMate est désormais une application de bureau gratuite et open source pour Windows, macOS et Linux. Elle fonctionne sur votre ordinateur : pas de compte, pas de serveur, pas de suivi.",
        it: "KontoMate ora è un'app desktop gratuita e open source per Windows, macOS e Linux. Funziona sul tuo computer: nessun account, nessun server, nessun tracciamento.",
        pl: "KontoMate to teraz darmowa aplikacja desktopowa o otwartym kodzie dla Windows, macOS i Linux. Działa na Twoim komputerze: bez konta, bez serwera, bez śledzenia.",
        ro: "KontoMate este acum o aplicație desktop gratuită, cu cod deschis, pentru Windows, macOS și Linux. Rulează pe calculatorul dumneavoastră: fără cont, fără server, fără urmărire.",
      } },
      { kind: "new", text: {
        en: "Your data stays in a folder on your computer, with a backup every day and before every update. Settings → Your data can restore or move it.",
        bg: "Данните ви стоят в папка на компютъра ви, с архив всеки ден и преди всяко обновяване. Настройки → Вашите данни може да ги възстанови или премести.",
        de: "Ihre Daten bleiben in einem Ordner auf Ihrem Computer, mit einer Sicherung jeden Tag und vor jedem Update. Unter Einstellungen → Deine Daten können Sie sie wiederherstellen oder verschieben.",
        es: "Sus datos se quedan en una carpeta de su ordenador, con una copia de seguridad cada día y antes de cada actualización. En Ajustes → Sus datos puede restaurarlos o moverlos.",
        fr: "Vos données restent dans un dossier sur votre ordinateur, avec une sauvegarde chaque jour et avant chaque mise à jour. Réglages → Vos données permet de les restaurer ou de les déplacer.",
        it: "I tuoi dati restano in una cartella sul tuo computer, con un backup ogni giorno e prima di ogni aggiornamento. Da Impostazioni → I tuoi dati puoi ripristinarli o spostarli.",
        pl: "Twoje dane zostają w folderze na Twoim komputerze, z kopią zapasową codziennie i przed każdą aktualizacją. W Ustawienia → Twoje dane możesz je przywrócić lub przenieść.",
        ro: "Datele dumneavoastră rămân într-un folder pe calculator, cu o copie de rezervă în fiecare zi și înainte de fiecare actualizare. Din Setări → Datele dumneavoastră le puteți restaura sau muta.",
      } },
      { kind: "new", text: {
        en: "Connect your bank through your own Enable Banking application, and Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit or eToro with your own read-only key. Keys stay encrypted on your computer.",
        bg: "Свържете банката си през собствено приложение в Enable Banking, а Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit или eToro със собствен ключ само за четене. Ключовете остават шифровани на компютъра ви.",
        de: "Verbinden Sie Ihre Bank über Ihre eigene Enable-Banking-Anwendung, und Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit oder eToro mit Ihrem eigenen Nur-Lese-Schlüssel. Die Schlüssel bleiben verschlüsselt auf Ihrem Computer.",
        es: "Conecte su banco con su propia aplicación de Enable Banking, y Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit o eToro con su propia clave de solo lectura. Las claves quedan cifradas en su ordenador.",
        fr: "Connectez votre banque via votre propre application Enable Banking, et Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit ou eToro avec votre propre clé en lecture seule. Les clés restent chiffrées sur votre ordinateur.",
        it: "Collega la tua banca con la tua applicazione Enable Banking, e Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit o eToro con la tua chiave di sola lettura. Le chiavi restano cifrate sul tuo computer.",
        pl: "Połącz bank przez własną aplikację Enable Banking, a Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit lub eToro własnym kluczem tylko do odczytu. Klucze zostają zaszyfrowane na Twoim komputerze.",
        ro: "Conectați banca prin propria aplicație Enable Banking, iar Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit sau eToro cu propria cheie doar pentru citire. Cheile rămân criptate pe calculatorul dumneavoastră.",
      } },
      { kind: "new", text: {
        en: "AI with your own key (OpenRouter, or a local model such as Ollama), and Claude, Codex or Cursor can read your data through the built-in MCP server.",
        bg: "AI със собствен ключ (OpenRouter или локален модел като Ollama), а Claude, Codex или Cursor могат да четат данните ви през вградения MCP сървър.",
        de: "KI mit Ihrem eigenen Schlüssel (OpenRouter oder ein lokales Modell wie Ollama), und Claude, Codex oder Cursor können Ihre Daten über den eingebauten MCP-Server lesen.",
        es: "IA con su propia clave (OpenRouter o un modelo local como Ollama), y Claude, Codex o Cursor pueden leer sus datos con el servidor MCP integrado.",
        fr: "L'IA avec votre propre clé (OpenRouter, ou un modèle local comme Ollama), et Claude, Codex ou Cursor peuvent lire vos données via le serveur MCP intégré.",
        it: "IA con la tua chiave (OpenRouter o un modello locale come Ollama), e Claude, Codex o Cursor possono leggere i tuoi dati tramite il server MCP integrato.",
        pl: "AI z własnym kluczem (OpenRouter lub model lokalny, np. Ollama), a Claude, Codex czy Cursor mogą czytać Twoje dane przez wbudowany serwer MCP.",
        ro: "AI cu propria cheie (OpenRouter sau un model local precum Ollama), iar Claude, Codex sau Cursor vă pot citi datele prin serverul MCP integrat.",
      } },
    ],
  },
];

export const LATEST_VERSION = RELEASES[0].version;
export const BUILD_ID: string = __BUILD_ID__;
