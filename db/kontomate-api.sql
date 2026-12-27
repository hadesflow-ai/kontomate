-- kontomate-api.sql — the KontoMate API as Postgres functions (schema "api").
--
-- The local server (server/) calls one of these with $1/$2/$3 parameters and returns the JSON:
--   api.finance(method, params, user_id)   what the app calls: POST /api/finance, and the assistant's and MCP tools
--   api.internal(method, params, user_id)  only the server itself (sync storage, bank sessions, delete-all);
--                                          never reachable from the browser
--   api.job_*()                            the scheduler (server/jobs.ts: prices, alerts, snapshots, reports)
--
-- user_id comes from the server, never from params (the desktop app has one user, id 1). The dispatchers set it for
-- the transaction (api.uid()) and row-level security keeps every query to that user's rows. The server connects as
-- the role kontomate_app (end of this file); the API refuses a superuser.
--
-- A method "domain.name" maps to the function api.f_domain__name(params jsonb) (api.i_… for internal). Add a
-- method = add a function; no dispatcher edits. Errors are raised with api.fail('<code>') (ERRCODE P0001), which
-- the server returns as HTTP 400 { error: "<code>" }.
--
-- Re-runnable (CREATE OR REPLACE): the app runs it after kontomate-schema.sql at every start.

CREATE SCHEMA IF NOT EXISTS api;

-- ===========================================================================
-- Helpers
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.fail(msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING MESSAGE = msg, ERRCODE = 'P0001';
END $$;

-- Bulgaria has used the euro since 01.01.2026. This rate is fixed for good.
CREATE OR REPLACE FUNCTION api.leva_per_euro() RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT 1.95583 $$;

-- amount in currency → EUR (NULL when the rate is unknown).
CREATE OR REPLACE FUNCTION api.to_eur(amount numeric, currency text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN amount IS NULL THEN NULL
    WHEN upper(coalesce(currency, 'EUR')) = 'EUR' THEN amount
    WHEN upper(currency) = 'BGN' THEN amount / api.leva_per_euro()
    ELSE amount / NULLIF((SELECT f.per_eur FROM public.fx_rates f WHERE f.currency = upper(to_eur.currency)), 0::numeric)
  END
$$;

-- An amount in another currency, over the euro (NULL when a rate is unknown).
CREATE OR REPLACE FUNCTION api.to_currency(amount numeric, cur text, target text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN upper(cur) = upper(target) THEN amount WHEN upper(target) = 'EUR' THEN api.to_eur(amount, cur)
    ELSE api.to_eur(amount, cur) * (SELECT f.per_eur FROM fx_rates f WHERE f.currency = upper(target)) END
$$;

-- Nothing is stored in leva. What still comes in them (an old statement, a bank's old payments) becomes euros before it is
-- compared or stored: money rounded to cents, a price for one unit to 8 decimals. Other currencies stay as they are.
CREATE OR REPLACE FUNCTION api.no_leva(amount numeric, currency text, digits int DEFAULT 2) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN upper(btrim(currency)) = 'BGN' THEN round(amount / api.leva_per_euro(), digits) ELSE amount END $$;
CREATE OR REPLACE FUNCTION api.no_leva(currency text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN upper(btrim(currency)) = 'BGN' THEN 'EUR' ELSE currency END $$;
-- The same for the amount at key amt of a JSON object, in the currency at key cur, or in dflt when it names none.
CREATE OR REPLACE FUNCTION api.no_leva(o jsonb, amt text, cur text DEFAULT 'currency', digits int DEFAULT 2, dflt text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN upper(btrim(coalesce(nullif(o->>cur, ''), dflt))) = 'BGN'
    THEN o || jsonb_build_object(amt, api.no_leva(nullif(o->>amt, '')::numeric, 'BGN', digits), cur, 'EUR') ELSE o END
$$;

-- Planned amount per month for a frequency.
CREATE OR REPLACE FUNCTION api.monthly_equiv(amount numeric, frequency text) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE frequency
    WHEN 'weekly' THEN amount * 52 / 12
    WHEN 'quarterly' THEN amount / 3
    WHEN 'yearly' THEN amount / 12
    ELSE amount
  END
$$;

-- A new user's settings until they change them.
CREATE OR REPLACE FUNCTION api.setting_defaults() RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT '{"language": "en", "monthly_report_enabled": true, "insights_enabled": false, "mcp_writes": false}'::jsonb
$$;

-- The current user's setting, else the app-level one (app_base_url), else the default.
CREATE OR REPLACE FUNCTION api.setting(k text) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT value FROM user_settings WHERE key = k), (SELECT value FROM app_settings WHERE key = k), api.setting_defaults() -> k)
$$;

-- ---------------------------------------------------------------------------
-- Language of server-made text (notifications, report title): the current user's
-- "language" setting, saved by the app's language picker. Same codes as src/i18n.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION api.lang() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN l IN ('en', 'bg', 'de', 'es', 'fr', 'it', 'pl', 'ro') THEN l ELSE 'en' END
  FROM (SELECT coalesce(api.setting('language') #>> '{}', 'en') AS l) x
$$;

-- 1532.2 → "1,532.20" (en) / "1.532,20" (de, es, it, ro) / "1 532,20" (bg, fr, pl).
CREATE OR REPLACE FUNCTION api.fmt_num(v numeric, digits int DEFAULT 2) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN v < 0 THEN '−' ELSE '' END
    || translate(to_char(abs(round(v, digits)), 'FM999,999,999,990' || CASE WHEN digits > 0 THEN '.' || repeat('0', digits) ELSE '' END),
         ',.', CASE api.lang() WHEN 'en' THEN ',.' WHEN 'bg' THEN ' ,' WHEN 'fr' THEN ' ,' WHEN 'pl' THEN ' ,' ELSE '.,' END)
$$;

-- Money in the owner's language: "€1,532.20" (en) or "1 532,20 €".
CREATE OR REPLACE FUNCTION api.fmt_money(v numeric, cur text DEFAULT 'EUR') RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN api.lang() = 'en' AND sym IN ('€', '$', '£')
    THEN CASE WHEN v < 0 THEN '−' ELSE '' END || sym || api.fmt_num(abs(v))
    ELSE api.fmt_num(v) || ' ' || sym END
  FROM (SELECT CASE upper(coalesce(cur, 'EUR')) WHEN 'EUR' THEN '€' WHEN 'USD' THEN '$' WHEN 'GBP' THEN '£' ELSE upper(cur) END AS sym) s
$$;

-- 22/10/2026 (en, es, fr, it) or 22.10.2026 (bg, de, pl, ro); with_year false → day and month only.
CREATE OR REPLACE FUNCTION api.fmt_date(d date, with_year boolean DEFAULT true) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char(d, CASE WHEN api.lang() IN ('en', 'es', 'fr', 'it') THEN 'DD/MM' || CASE WHEN with_year THEN '/YYYY' ELSE '' END
                         ELSE 'DD.MM' || CASE WHEN with_year THEN '.YYYY' ELSE '' END END)
$$;

-- "2026-09" → "09/2026" / "09.2026".
CREATE OR REPLACE FUNCTION api.fmt_period(per text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN per ~ '^\d{4}-\d{2}$' THEN substr(per, 6, 2) || CASE WHEN api.lang() IN ('en', 'es', 'fr', 'it') THEN '/' ELSE '.' END || substr(per, 1, 4) ELSE per END
$$;

-- BEGIN GENERATED api.messages (scripts/gen-sql-messages.mjs from db/messages.json + src/i18n/locales) --
CREATE OR REPLACE FUNCTION api.messages() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT $msg${"price.above":{"en":"{symbol} above {price}","bg":"{symbol} над {price}","de":"{symbol} über {price}","es":"{symbol} por encima de {price}","fr":"{symbol} au-dessus de {price}","it":"{symbol} sopra {price}","pl":"{symbol} powyżej {price}","ro":"{symbol} peste {price}"},"price.below":{"en":"{symbol} below {price}","bg":"{symbol} под {price}","de":"{symbol} unter {price}","es":"{symbol} por debajo de {price}","fr":"{symbol} en dessous de {price}","it":"{symbol} sotto {price}","pl":"{symbol} poniżej {price}","ro":"{symbol} sub {price}"},"price.move":{"en":"{symbol} is moving sharply: {pct}% in 24h","bg":"{symbol} се движи силно: {pct}% за 24ч","de":"{symbol} bewegt sich stark: {pct} % in 24 Std.","es":"{symbol} se mueve con fuerza: {pct} % en 24 h","fr":"{symbol} bouge fortement : {pct} % en 24 h","it":"{symbol} si muove molto: {pct}% in 24 h","pl":"{symbol} mocno się porusza: {pct}% w 24 h","ro":"{symbol} se mișcă puternic: {pct}% în 24 h"},"price.body":{"en":"{asset} is at {price}{change}.","bg":"{asset} е {price}{change}.","de":"{asset} steht bei {price}{change}.","es":"{asset} está a {price}{change}.","fr":"{asset} est à {price}{change}.","it":"{asset} è a {price}{change}.","pl":"{asset} kosztuje {price}{change}.","ro":"{asset} este la {price}{change}."},"price.change":{"en":" ({pct}% in 24h)","bg":" ({pct}% за 24ч)","de":" ({pct} % in 24 Std.)","es":" ({pct} % en 24 h)","fr":" ({pct} % en 24 h)","it":" ({pct}% in 24 h)","pl":" ({pct}% w 24 h)","ro":" ({pct}% în 24 h)"},"price.perGram":{"en":"/g","bg":"/г","de":"/g","es":"/g","fr":"/g","it":"/g","pl":"/g","ro":"/g"},"budget.whole":{"en":"The monthly budget is used up","bg":"Месечният бюджет е изчерпан","de":"Das Monatsbudget ist aufgebraucht","es":"El presupuesto mensual se ha agotado","fr":"Le budget mensuel est épuisé","it":"Il budget mensile è esaurito","pl":"Miesięczny budżet się wyczerpał","ro":"Bugetul lunar s-a epuizat"},"budget.category":{"en":"Budget “{category}” is used up","bg":"Бюджет „{category}“ е изчерпан","de":"Budget „{category}“ ist aufgebraucht","es":"El presupuesto «{category}» se ha agotado","fr":"Le budget « {category} » est épuisé","it":"Il budget «{category}» è esaurito","pl":"Budżet „{category}” się wyczerpał","ro":"Bugetul „{category}” s-a epuizat"},"budget.body":{"en":"Spent {spent} of {budget} ({pct}%) this month.","bg":"Похарчени {spent} от {budget} ({pct}%) този месец.","de":"{spent} von {budget} ({pct} %) diesen Monat ausgegeben.","es":"Gastado {spent} de {budget} ({pct} %) este mes.","fr":"{spent} dépensés sur {budget} ({pct} %) ce mois-ci.","it":"Spesi {spent} su {budget} ({pct}%) questo mese.","pl":"Wydano {spent} z {budget} ({pct}%) w tym miesiącu.","ro":"Cheltuit {spent} din {budget} ({pct}%) luna aceasta."},"budget.bodyWhole":{"en":"Spent {spent} of {budget} ({pct}%) this month in the categories with a limit.","bg":"Похарчени {spent} от {budget} ({pct}%) този месец в категориите с лимит.","de":"{spent} von {budget} ({pct} %) diesen Monat in den Kategorien mit Limit ausgegeben.","es":"Gastado {spent} de {budget} ({pct} %) este mes en las categorías con límite.","fr":"{spent} dépensés sur {budget} ({pct} %) ce mois-ci dans les catégories avec une limite.","it":"Spesi {spent} su {budget} ({pct}%) questo mese nelle categorie con un limite.","pl":"Wydano {spent} z {budget} ({pct}%) w tym miesiącu w kategoriach z limitem.","ro":"Cheltuit {spent} din {budget} ({pct}%) luna aceasta în categoriile cu limită."},"large.title":{"en":"Large expense: {amount}","bg":"Голям разход: {amount}","de":"Große Ausgabe: {amount}","es":"Gasto grande: {amount}","fr":"Grosse dépense : {amount}","it":"Spesa elevata: {amount}","pl":"Duży wydatek: {amount}","ro":"Cheltuială mare: {amount}"},"large.body":{"en":"{who} — {account}, {date}.","bg":"{who} — {account}, {date}.","de":"{who} — {account}, {date}.","es":"{who} — {account}, {date}.","fr":"{who} — {account}, {date}.","it":"{who} — {account}, {date}.","pl":"{who} — {account}, {date}.","ro":"{who} — {account}, {date}."},"noDescription":{"en":"No description","bg":"Без описание","de":"Ohne Beschreibung","es":"Sin descripción","fr":"Sans description","it":"Senza descrizione","pl":"Bez opisu","ro":"Fără descriere"},"low.title":{"en":"Low balance: {account}","bg":"Нисък баланс: {account}","de":"Niedriger Kontostand: {account}","es":"Saldo bajo: {account}","fr":"Solde bas : {account}","it":"Saldo basso: {account}","pl":"Niskie saldo: {account}","ro":"Sold scăzut: {account}"},"low.body":{"en":"Available {amount} (threshold {threshold}).","bg":"Наличност {amount} (праг {threshold}).","de":"Verfügbar {amount} (Schwelle {threshold}).","es":"Disponible {amount} (umbral {threshold}).","fr":"Disponible {amount} (seuil {threshold}).","it":"Disponibile {amount} (soglia {threshold}).","pl":"Dostępne {amount} (próg {threshold}).","ro":"Disponibil {amount} (prag {threshold})."},"recurring.title":{"en":"Investment: {name}","bg":"Инвестиция: {name}","de":"Investition: {name}","es":"Inversión: {name}","fr":"Investissement : {name}","it":"Investimento: {name}","pl":"Inwestycja: {name}","ro":"Investiție: {name}"},"recurring.today":{"en":"{amount} into {platform}, today.","bg":"{amount} в {platform} — днес.","de":"{amount} bei {platform}, heute.","es":"{amount} en {platform}, hoy.","fr":"{amount} sur {platform}, aujourd’hui.","it":"{amount} su {platform}, oggi.","pl":"{amount} w {platform}, dzisiaj.","ro":"{amount} în {platform}, azi."},"recurring.overdue":{"en":"{amount} into {platform}, overdue since {date}.","bg":"{amount} в {platform} — просрочена от {date}.","de":"{amount} bei {platform}, überfällig seit {date}.","es":"{amount} en {platform}, vencida desde el {date}.","fr":"{amount} sur {platform}, en retard depuis le {date}.","it":"{amount} su {platform}, in ritardo dal {date}.","pl":"{amount} w {platform}, zaległa od {date}.","ro":"{amount} în {platform}, întârziată din {date}."},"recurring.due":{"en":"{amount} into {platform}, on {date}.","bg":"{amount} в {platform} — на {date}.","de":"{amount} bei {platform}, am {date}.","es":"{amount} en {platform}, el {date}.","fr":"{amount} sur {platform}, le {date}.","it":"{amount} su {platform}, il {date}.","pl":"{amount} w {platform}, {date}.","ro":"{amount} în {platform}, pe {date}."},"sync.expired":{"en":"Access expired: {name}","bg":"Изтекъл достъп: {name}","de":"Zugriff abgelaufen: {name}","es":"Acceso caducado: {name}","fr":"Accès expiré : {name}","it":"Accesso scaduto: {name}","pl":"Dostęp wygasł: {name}","ro":"Acces expirat: {name}"},"sync.error":{"en":"Sync error: {name}","bg":"Грешка при синхронизация: {name}","de":"Synchronisierungsfehler: {name}","es":"Error de sincronización: {name}","fr":"Erreur de synchronisation : {name}","it":"Errore di sincronizzazione: {name}","pl":"Błąd synchronizacji: {name}","ro":"Eroare de sincronizare: {name}"},"sync.check":{"en":"Check the connection.","bg":"Проверете връзката.","de":"Prüfe die Verbindung.","es":"Revisa la conexión.","fr":"Vérifiez la connexion.","it":"Controlla la connessione.","pl":"Sprawdź połączenie.","ro":"Verifică conexiunea."},"report.title":{"en":"Monthly report for {period}","bg":"Месечен отчет за {period}","de":"Monatsbericht für {period}","es":"Informe mensual de {period}","fr":"Rapport mensuel de {period}","it":"Report mensile di {period}","pl":"Raport miesięczny za {period}","ro":"Raport lunar pentru {period}"},"report.body":{"en":"Your financial report is ready.","bg":"Вашият финансов отчет е готов.","de":"Dein Finanzbericht ist fertig.","es":"Tu informe financiero está listo.","fr":"Votre rapport financier est prêt.","it":"Il tuo report finanziario è pronto.","pl":"Twój raport finansowy jest gotowy.","ro":"Raportul tău financiar este gata."},"portfolio.account":{"en":"{platform} (portfolio)","bg":"{platform} (портфейл)","de":"{platform} (Depot)","es":"{platform} (cartera)","fr":"{platform} (portefeuille)","it":"{platform} (portafoglio)","pl":"{platform} (portfel)","ro":"{platform} (portofoliu)"},"recurring.grams":{"en":"{quantity} g","bg":"{quantity} г","de":"{quantity} g","es":"{quantity} g","fr":"{quantity} g","it":"{quantity} g","pl":"{quantity} g","ro":"{quantity} g"},"recurring.units":{"en":"{quantity} pcs","bg":"{quantity} бр.","de":"{quantity} Stk.","es":"{quantity} uds.","fr":"{quantity} pcs","it":"{quantity} pz.","pl":"{quantity} szt.","ro":"{quantity} buc."},"recurring.approx":{"en":"{quantity} (≈ {amount})","bg":"{quantity} (≈ {amount})","de":"{quantity} (≈ {amount})","es":"{quantity} (≈ {amount})","fr":"{quantity} (≈ {amount})","it":"{quantity} (≈ {amount})","pl":"{quantity} (≈ {amount})","ro":"{quantity} (≈ {amount})"},"vehicle.title":{"en":"{car}: {item}","bg":"{car}: {item}","de":"{car}: {item}","es":"{car}: {item}","fr":"{car} : {item}","it":"{car}: {item}","pl":"{car}: {item}","ro":"{car}: {item}"},"vehicle.due":{"en":"Due on {date}{amount}.","bg":"Предстои на {date}{amount}.","de":"Fällig am {date}{amount}.","es":"Vence el {date}{amount}.","fr":"À faire le {date}{amount}.","it":"In scadenza il {date}{amount}.","pl":"Termin: {date}{amount}.","ro":"Scadent pe {date}{amount}."},"vehicle.today":{"en":"Due today{amount}.","bg":"Днес е крайният срок{amount}.","de":"Heute fällig{amount}.","es":"Vence hoy{amount}.","fr":"À faire aujourd’hui{amount}.","it":"Scade oggi{amount}.","pl":"Termin dzisiaj{amount}.","ro":"Scadent azi{amount}."},"vehicle.overdue":{"en":"Overdue since {date}{amount}.","bg":"Просрочено от {date}{amount}.","de":"Überfällig seit {date}{amount}.","es":"Vencido desde el {date}{amount}.","fr":"En retard depuis le {date}{amount}.","it":"Scaduto dal {date}{amount}.","pl":"Po terminie od {date}{amount}.","ro":"Întârziat din {date}{amount}."},"vehicle.kind.fuel":{"en":"Fuel","bg":"Гориво","de":"Kraftstoff","es":"Combustible","fr":"Carburant","it":"Carburante","pl":"Paliwo","ro":"Combustibil"},"vehicle.kind.insurance":{"en":"Third-party liability insurance","bg":"Гражданска отговорност","de":"Kfz-Haftpflicht","es":"Seguro obligatorio","fr":"Assurance responsabilité civile","it":"RC auto","pl":"OC","ro":"RCA"},"vehicle.kind.casco":{"en":"Comprehensive insurance (KASKO)","bg":"Каско","de":"Kaskoversicherung","es":"Seguro a todo riesgo","fr":"Assurance tous risques","it":"Kasko","pl":"AC","ro":"CASCO"},"vehicle.kind.vignette":{"en":"Vignette","bg":"Винетка","de":"Vignette","es":"Viñeta","fr":"Vignette","it":"Vignetta","pl":"Winieta","ro":"Rovinietă"},"vehicle.kind.tires":{"en":"Tyres","bg":"Гуми","de":"Reifen","es":"Neumáticos","fr":"Pneus","it":"Pneumatici","pl":"Opony","ro":"Anvelope"},"vehicle.kind.service":{"en":"Service (oil, filters)","bg":"Обслужване (масло, филтри)","de":"Wartung (Öl, Filter)","es":"Mantenimiento (aceite, filtros)","fr":"Entretien (huile, filtres)","it":"Tagliando (olio, filtri)","pl":"Serwis (olej, filtry)","ro":"Revizie (ulei, filtre)"},"vehicle.kind.repair":{"en":"Repair","bg":"Ремонт","de":"Reparatur","es":"Reparación","fr":"Réparation","it":"Riparazione","pl":"Naprawa","ro":"Reparație"},"vehicle.kind.inspection":{"en":"Technical inspection","bg":"Технически преглед","de":"Hauptuntersuchung","es":"Inspección técnica","fr":"Contrôle technique","it":"Revisione","pl":"Przegląd techniczny","ro":"ITP"},"vehicle.kind.tax":{"en":"Vehicle tax","bg":"Данък","de":"Kfz-Steuer","es":"Impuesto de circulación","fr":"Taxe sur le véhicule","it":"Bollo auto","pl":"Podatek","ro":"Impozit auto"},"vehicle.kind.parking":{"en":"Parking and tolls","bg":"Паркинг и пътни такси","de":"Parken und Maut","es":"Aparcamiento y peajes","fr":"Stationnement et péages","it":"Parcheggi e pedaggi","pl":"Parking i opłaty drogowe","ro":"Parcare și taxe de drum"},"vehicle.kind.wash":{"en":"Car wash","bg":"Автомивка","de":"Autowäsche","es":"Lavado","fr":"Lavage","it":"Autolavaggio","pl":"Myjnia","ro":"Spălătorie"},"vehicle.kind.fine":{"en":"Fines","bg":"Глоби","de":"Bußgelder","es":"Multas","fr":"Amendes","it":"Multe","pl":"Mandaty","ro":"Amenzi"},"vehicle.kind.other":{"en":"Other","bg":"Друго","de":"Sonstiges","es":"Otros","fr":"Autre","it":"Altro","pl":"Inne","ro":"Altele"},"property.kind.rent":{"en":"Rent","bg":"Наем","de":"Miete","es":"Alquiler","fr":"Loyer","it":"Affitto","pl":"Czynsz najmu","ro":"Chirie"},"property.kind.mortgage":{"en":"Mortgage","bg":"Ипотечен кредит","de":"Hypothek","es":"Hipoteca","fr":"Prêt immobilier","it":"Mutuo","pl":"Kredyt hipoteczny","ro":"Credit ipotecar"},"property.kind.electricity":{"en":"Electricity","bg":"Ток","de":"Strom","es":"Electricidad","fr":"Électricité","it":"Elettricità","pl":"Prąd","ro":"Electricitate"},"property.kind.water":{"en":"Water","bg":"Вода","de":"Wasser","es":"Agua","fr":"Eau","it":"Acqua","pl":"Woda","ro":"Apă"},"property.kind.heating":{"en":"Heating","bg":"Парно","de":"Heizung","es":"Calefacción","fr":"Chauffage","it":"Riscaldamento","pl":"Ogrzewanie","ro":"Încălzire"},"property.kind.gas":{"en":"Gas","bg":"Газ","de":"Gas","es":"Gas","fr":"Gaz","it":"Gas","pl":"Gaz","ro":"Gaz"},"property.kind.internet":{"en":"Internet and TV","bg":"Интернет и телевизия","de":"Internet und TV","es":"Internet y TV","fr":"Internet et TV","it":"Internet e TV","pl":"Internet i TV","ro":"Internet și TV"},"property.kind.fees":{"en":"Building fees","bg":"Входна такса","de":"Hausgeld","es":"Comunidad","fr":"Charges de copropriété","it":"Spese condominiali","pl":"Opłaty wspólnoty","ro":"Întreținere bloc"},"property.kind.tax":{"en":"Property tax and garbage fee","bg":"Данък сгради и такса смет","de":"Grundsteuer und Müllgebühr","es":"IBI y tasa de basuras","fr":"Taxe foncière et ordures","it":"IMU e TARI","pl":"Podatek od nieruchomości i śmieci","ro":"Impozit clădire și salubrizare"},"property.kind.insurance":{"en":"Home insurance","bg":"Застраховка имот","de":"Hausratversicherung","es":"Seguro de hogar","fr":"Assurance habitation","it":"Assicurazione casa","pl":"Ubezpieczenie domu","ro":"Asigurare locuință"},"property.kind.repair":{"en":"Repairs and maintenance","bg":"Ремонт и поддръжка","de":"Reparaturen und Instandhaltung","es":"Reparaciones y mantenimiento","fr":"Réparations et entretien","it":"Riparazioni e manutenzione","pl":"Naprawy i konserwacja","ro":"Reparații și întreținere"},"property.kind.furnishing":{"en":"Furniture and appliances","bg":"Обзавеждане и техника","de":"Möbel und Geräte","es":"Muebles y electrodomésticos","fr":"Meubles et électroménager","it":"Mobili ed elettrodomestici","pl":"Meble i AGD","ro":"Mobilă și electrocasnice"},"property.kind.cleaning":{"en":"Cleaning","bg":"Почистване","de":"Reinigung","es":"Limpieza","fr":"Ménage","it":"Pulizie","pl":"Sprzątanie","ro":"Curățenie"},"property.kind.other":{"en":"Other","bg":"Друго","de":"Sonstiges","es":"Otros","fr":"Autre","it":"Altro","pl":"Inne","ro":"Altele"},"property.kind.rent_income":{"en":"Rent received","bg":"Получен наем","de":"Erhaltene Miete","es":"Alquiler cobrado","fr":"Loyer perçu","it":"Affitto incassato","pl":"Otrzymany czynsz","ro":"Chirie încasată"},"demo.bank":{"en":"Demo Bank","bg":"Демо банка","de":"Demobank","es":"Banco demo","fr":"Banque démo","it":"Banca demo","pl":"Bank demo","ro":"Banca demo"},"demo.current":{"en":"Current account","bg":"Разплащателна сметка","de":"Girokonto","es":"Cuenta corriente","fr":"Compte courant","it":"Conto corrente","pl":"Konto osobiste","ro":"Cont curent"},"demo.savings":{"en":"Savings account","bg":"Спестовна сметка","de":"Sparkonto","es":"Cuenta de ahorro","fr":"Compte épargne","it":"Conto di risparmio","pl":"Konto oszczędnościowe","ro":"Cont de economii"},"demo.broker":{"en":"Demo Broker","bg":"Демо брокер","de":"Demobroker","es":"Bróker demo","fr":"Courtier démo","it":"Broker demo","pl":"Broker demo","ro":"Broker demo"},"demo.salary":{"en":"Salary","bg":"Заплата","de":"Gehalt","es":"Nómina","fr":"Salaire","it":"Stipendio","pl":"Wynagrodzenie","ro":"Salariu"},"demo.rent":{"en":"Rent","bg":"Наем","de":"Miete","es":"Alquiler","fr":"Loyer","it":"Affitto","pl":"Czynsz","ro":"Chirie"},"demo.landlord":{"en":"Landlord","bg":"Хазяин","de":"Vermieter","es":"Casero","fr":"Propriétaire","it":"Proprietario","pl":"Wynajmujący","ro":"Proprietar"},"demo.recurring":{"en":"ETF every month","bg":"ETF всеки месец","de":"ETF jeden Monat","es":"ETF cada mes","fr":"ETF chaque mois","it":"ETF ogni mese","pl":"ETF co miesiąc","ro":"ETF lunar"},"demo.goal":{"en":"Emergency fund","bg":"Спешен фонд","de":"Notgroschen","es":"Fondo de emergencia","fr":"Épargne de précaution","it":"Fondo di emergenza","pl":"Fundusz awaryjny","ro":"Fond de urgență"},"demo.car":{"en":"Family car","bg":"Семейна кола","de":"Familienauto","es":"Coche familiar","fr":"Voiture familiale","it":"Auto di famiglia","pl":"Samochód rodzinny","ro":"Mașina familiei"},"demo.home":{"en":"Flat in Sofia","bg":"Апартамент в София","de":"Wohnung in Sofia","es":"Piso en Sofía","fr":"Appartement à Sofia","it":"Appartamento a Sofia","pl":"Mieszkanie w Sofii","ro":"Apartament în Sofia"},"demo.rental":{"en":"Studio for rent","bg":"Студио под наем","de":"Vermietetes Studio","es":"Estudio en alquiler","fr":"Studio loué","it":"Monolocale in affitto","pl":"Kawalerka na wynajem","ro":"Garsonieră de închiriat"},"demo.gold":{"en":"1 g of gold every month","bg":"1 г злато всеки месец","de":"1 g Gold jeden Monat","es":"1 g de oro cada mes","fr":"1 g d’or chaque mois","it":"1 g d’oro ogni mese","pl":"1 g złota co miesiąc","ro":"1 g de aur lunar"},"demo.r.summary":{"en":"### Summary","bg":"### Накратко","de":"### Überblick","es":"### Resumen","fr":"### En bref","it":"### In sintesi","pl":"### Podsumowanie","ro":"### Pe scurt"},"demo.r.income":{"en":"- **Income:** {amount}","bg":"- **Приходи:** {amount}","de":"- **Einnahmen:** {amount}","es":"- **Ingresos:** {amount}","fr":"- **Revenus :** {amount}","it":"- **Entrate:** {amount}","pl":"- **Przychody:** {amount}","ro":"- **Venituri:** {amount}"},"demo.r.spentLess":{"en":"- **Spending:** {amount}, {diff} less than the month before","bg":"- **Разходи:** {amount}, с {diff} по-малко от предходния месец","de":"- **Ausgaben:** {amount}, {diff} weniger als im Vormonat","es":"- **Gastos:** {amount}, {diff} menos que el mes anterior","fr":"- **Dépenses :** {amount}, {diff} de moins que le mois précédent","it":"- **Spese:** {amount}, {diff} in meno rispetto al mese precedente","pl":"- **Wydatki:** {amount}, o {diff} mniej niż w poprzednim miesiącu","ro":"- **Cheltuieli:** {amount}, cu {diff} mai puțin decât luna trecută"},"demo.r.spentMore":{"en":"- **Spending:** {amount}, {diff} more than the month before","bg":"- **Разходи:** {amount}, с {diff} повече от предходния месец","de":"- **Ausgaben:** {amount}, {diff} mehr als im Vormonat","es":"- **Gastos:** {amount}, {diff} más que el mes anterior","fr":"- **Dépenses :** {amount}, {diff} de plus que le mois précédent","it":"- **Spese:** {amount}, {diff} in più rispetto al mese precedente","pl":"- **Wydatki:** {amount}, o {diff} więcej niż w poprzednim miesiącu","ro":"- **Cheltuieli:** {amount}, cu {diff} mai mult decât luna trecută"},"demo.r.spent":{"en":"- **Spending:** {amount}","bg":"- **Разходи:** {amount}","de":"- **Ausgaben:** {amount}","es":"- **Gastos:** {amount}","fr":"- **Dépenses :** {amount}","it":"- **Spese:** {amount}","pl":"- **Wydatki:** {amount}","ro":"- **Cheltuieli:** {amount}"},"demo.r.saved":{"en":"- **Left over:** {amount}, {pct}% of income","bg":"- **Остатък:** {amount}, {pct}% от приходите","de":"- **Übrig:** {amount}, {pct} % der Einnahmen","es":"- **Ahorro:** {amount}, el {pct} % de los ingresos","fr":"- **Reste :** {amount}, soit {pct} % des revenus","it":"- **Avanzo:** {amount}, il {pct}% delle entrate","pl":"- **Zostało:** {amount}, {pct}% przychodów","ro":"- **Rămas:** {amount}, {pct}% din venituri"},"demo.r.networth":{"en":"- **Net worth:** {amount} at the end of the month ({change} over the month)","bg":"- **Нетно състояние:** {amount} в края на месеца ({change} за месеца)","de":"- **Nettovermögen:** {amount} am Monatsende ({change} im Monat)","es":"- **Patrimonio neto:** {amount} a final de mes ({change} en el mes)","fr":"- **Patrimoine net :** {amount} en fin de mois ({change} sur le mois)","it":"- **Patrimonio netto:** {amount} a fine mese ({change} nel mese)","pl":"- **Majątek netto:** {amount} na koniec miesiąca ({change} w ciągu miesiąca)","ro":"- **Avere net:** {amount} la sfârșitul lunii ({change} în lună)"},"demo.r.where":{"en":"### Where the money went","bg":"### За какво отидоха парите","de":"### Wohin das Geld ging","es":"### En qué se fue el dinero","fr":"### Où est passé l’argent","it":"### Dove sono andati i soldi","pl":"### Na co poszły pieniądze","ro":"### Unde s-au dus banii"},"demo.r.tableHead":{"en":"| Category | Spent | Budget |","bg":"| Категория | Похарчено | Бюджет |","de":"| Kategorie | Ausgegeben | Budget |","es":"| Categoría | Gastado | Presupuesto |","fr":"| Catégorie | Dépensé | Budget |","it":"| Categoria | Speso | Budget |","pl":"| Kategoria | Wydano | Budżet |","ro":"| Categorie | Cheltuit | Buget |"},"demo.r.over":{"en":"{budget} (over)","bg":"{budget} (надвишен)","de":"{budget} (überschritten)","es":"{budget} (superado)","fr":"{budget} (dépassé)","it":"{budget} (superato)","pl":"{budget} (przekroczony)","ro":"{budget} (depășit)"},"demo.r.budgetsKept":{"en":"Every budget was kept.","bg":"Всички бюджети са спазени.","de":"Alle Budgets wurden eingehalten.","es":"Se cumplieron todos los presupuestos.","fr":"Tous les budgets ont été respectés.","it":"Tutti i budget sono stati rispettati.","pl":"Wszystkie budżety zostały dotrzymane.","ro":"Toate bugetele au fost respectate."},"demo.r.investments":{"en":"### Investments","bg":"### Инвестиции","de":"### Investitionen","es":"### Inversiones","fr":"### Investissements","it":"### Investimenti","pl":"### Inwestycje","ro":"### Investiții"},"demo.r.invDone":{"en":"- {name}: done ({amount})","bg":"- {name}: направено ({amount})","de":"- {name}: erledigt ({amount})","es":"- {name}: hecho ({amount})","fr":"- {name} : fait ({amount})","it":"- {name}: fatto ({amount})","pl":"- {name}: zrobione ({amount})","ro":"- {name}: făcut ({amount})"},"demo.r.invMissed":{"en":"- {name}: **not recorded** this month","bg":"- {name}: **не е отбелязано** този месец","de":"- {name}: diesen Monat **nicht erfasst**","es":"- {name}: **no registrado** este mes","fr":"- {name} : **non enregistré** ce mois-ci","it":"- {name}: **non registrato** questo mese","pl":"- {name}: **nie odnotowano** w tym miesiącu","ro":"- {name}: **neînregistrat** luna aceasta"},"demo.r.goals":{"en":"### Goals","bg":"### Цели","de":"### Ziele","es":"### Objetivos","fr":"### Objectifs","it":"### Obiettivi","pl":"### Cele","ro":"### Obiective"},"demo.r.goal":{"en":"- {name}: {current} of {target} ({pct}%)","bg":"- {name}: {current} от {target} ({pct}%)","de":"- {name}: {current} von {target} ({pct} %)","es":"- {name}: {current} de {target} ({pct} %)","fr":"- {name} : {current} sur {target} ({pct} %)","it":"- {name}: {current} su {target} ({pct}%)","pl":"- {name}: {current} z {target} ({pct}%)","ro":"- {name}: {current} din {target} ({pct}%)"},"demo.r.look":{"en":"### Worth a look","bg":"### Струва си да погледнете","de":"### Einen Blick wert","es":"### Vale la pena mirar","fr":"### À regarder","it":"### Da guardare","pl":"### Warto zerknąć","ro":"### Merită o privire"},"demo.r.priceUp":{"en":"- **{name}** now charges {new} instead of {old}: {year} more a year.","bg":"- **{name}** вече таксува {new} вместо {old}: с {year} повече на година.","de":"- **{name}** bucht jetzt {new} statt {old} ab: {year} mehr im Jahr.","es":"- **{name}** ahora cobra {new} en lugar de {old}: {year} más al año.","fr":"- **{name}** prélève désormais {new} au lieu de {old} : {year} de plus par an.","it":"- **{name}** ora addebita {new} invece di {old}: {year} in più all’anno.","pl":"- **{name}** pobiera teraz {new} zamiast {old}: {year} więcej rocznie.","ro":"- **{name}** încasează acum {new} în loc de {old}: cu {year} mai mult pe an."},"demo.r.subsTotal":{"en":"- Subscriptions and regular bills came to {amount} this month.","bg":"- Абонаментите и редовните сметки са {amount} този месец.","de":"- Abos und regelmäßige Rechnungen: {amount} in diesem Monat.","es":"- Suscripciones y facturas fijas: {amount} este mes.","fr":"- Abonnements et factures régulières : {amount} ce mois-ci.","it":"- Abbonamenti e bollette fisse: {amount} questo mese.","pl":"- Subskrypcje i stałe rachunki: {amount} w tym miesiącu.","ro":"- Abonamentele și facturile regulate: {amount} luna aceasta."},"demo.r.catDown":{"en":"- **{name}** came to {amount}, {diff} less than the month before.","bg":"- **{name}**: {amount}, с {diff} по-малко от предходния месец.","de":"- **{name}**: {amount}, {diff} weniger als im Vormonat.","es":"- **{name}**: {amount}, {diff} menos que el mes anterior.","fr":"- **{name}** : {amount}, {diff} de moins que le mois précédent.","it":"- **{name}**: {amount}, {diff} in meno rispetto al mese precedente.","pl":"- **{name}**: {amount}, o {diff} mniej niż w poprzednim miesiącu.","ro":"- **{name}**: {amount}, cu {diff} mai puțin decât luna trecută."},"demo.r.catUp":{"en":"- **{name}** came to {amount}, {diff} more than the month before.","bg":"- **{name}**: {amount}, с {diff} повече от предходния месец.","de":"- **{name}**: {amount}, {diff} mehr als im Vormonat.","es":"- **{name}**: {amount}, {diff} más que el mes anterior.","fr":"- **{name}** : {amount}, {diff} de plus que le mois précédent.","it":"- **{name}**: {amount}, {diff} in più rispetto al mese precedente.","pl":"- **{name}**: {amount}, o {diff} więcej niż w poprzednim miesiącu.","ro":"- **{name}**: {amount}, cu {diff} mai mult decât luna trecută."},"demo.r.footer":{"en":"*Sample report from the demo data. KontoMate writes yours from your own data at the start of every month. This is information, not investment advice.*","bg":"*Примерен отчет от демо данните. KontoMate пише вашия от вашите данни в началото на всеки месец. Това е информация, а не инвестиционен съвет.*","de":"*Beispielbericht aus den Demodaten. KontoMate schreibt deinen zu Beginn jedes Monats aus deinen eigenen Daten. Dies ist eine Information, keine Anlageberatung.*","es":"*Informe de ejemplo con los datos de la demo. KontoMate escribe el tuyo con tus propios datos al comienzo de cada mes. Esto es información, no asesoramiento de inversión.*","fr":"*Rapport d’exemple tiré des données de démo. KontoMate rédige le vôtre à partir de vos propres données au début de chaque mois. Ceci est une information, pas un conseil en investissement.*","it":"*Report di esempio dai dati demo. KontoMate scrive il tuo dai tuoi dati all’inizio di ogni mese. Questa è un’informazione, non una consulenza sugli investimenti.*","pl":"*Przykładowy raport z danych demo. KontoMate pisze twój z twoich własnych danych na początku każdego miesiąca. To informacja, nie porada inwestycyjna.*","ro":"*Raport de exemplu din datele demo. KontoMate îl scrie pe al tău din propriile date la începutul fiecărei luni. Aceasta este o informație, nu un sfat de investiții.*"},"demo.r.footerOwn":{"en":"*This is information, not investment advice.*","bg":"*Това е информация, а не инвестиционен съвет.*","de":"*Dies ist eine Information, keine Anlageberatung.*","es":"*Esto es información, no asesoramiento de inversión.*","fr":"*Ceci est une information, pas un conseil en investissement.*","it":"*Questa è un’informazione, non una consulenza sugli investimenti.*","pl":"*To informacja, nie porada inwestycyjna.*","ro":"*Aceasta este o informație, nu un sfat de investiții.*"},"assistant.refuse.advice":{"en":"I can't give investment advice, so I won't say what to buy, sell or hold, or whether something is a good opportunity. I can show you the facts about your own money in KontoMate: what you hold, how it has changed and what you spend. What would you like to see?","bg":"Не мога да давам инвестиционни съвети, затова няма да кажа какво да купите, продадете или задържите, нито дали нещо е добра възможност. Мога да ви покажа фактите за вашите пари в KontoMate: какво притежавате, как се е променило и за какво харчите. Какво искате да видите?","de":"Ich kann keine Anlageberatung geben, also sage ich nicht, was du kaufen, verkaufen oder halten sollst oder ob etwas eine gute Gelegenheit ist. Ich kann dir die Fakten zu deinem eigenen Geld in KontoMate zeigen: was du besitzt, wie es sich entwickelt hat und wofür du ausgibst. Was möchtest du sehen?","es":"No puedo dar asesoramiento de inversión, así que no te diré qué comprar, vender o mantener, ni si algo es una buena oportunidad. Puedo mostrarte los datos de tu propio dinero en KontoMate: lo que tienes, cómo ha cambiado y en qué gastas. ¿Qué te gustaría ver?","fr":"Je ne peux pas donner de conseils en investissement : je ne vous dirai donc pas quoi acheter, vendre ou garder, ni si quelque chose est une bonne opportunité. Je peux vous montrer les faits sur votre propre argent dans KontoMate : ce que vous détenez, comment cela a évolué et ce que vous dépensez. Que voulez-vous voir ?","it":"Non posso dare consigli di investimento, quindi non ti dirò cosa comprare, vendere o tenere, né se qualcosa è una buona occasione. Posso mostrarti i fatti sul tuo denaro in KontoMate: cosa possiedi, come è cambiato e quanto spendi. Cosa vuoi vedere?","pl":"Nie mogę udzielać porad inwestycyjnych, więc nie powiem, co kupić, sprzedać lub zatrzymać, ani czy coś jest dobrą okazją. Mogę pokazać fakty o twoich własnych pieniądzach w KontoMate: co posiadasz, jak to się zmieniło i na co wydajesz. Co chcesz zobaczyć?","ro":"Nu pot oferi sfaturi de investiții, așa că nu îți voi spune ce să cumperi, să vinzi sau să păstrezi, nici dacă ceva e o oportunitate bună. Îți pot arăta faptele despre banii tăi din KontoMate: ce deții, cum s-a schimbat și pe ce cheltuiești. Ce ai vrea să vezi?"},"assistant.refuse.offTopic":{"en":"I can only help with KontoMate: your own money in the app and how to use it, so I can't answer that one. For questions about the app, open Support (under Help in the menu) or write to support@kontomate.com.","bg":"Мога да помагам само с KontoMate: вашите пари в приложението и как се използва, затова не мога да отговоря на това. За въпроси за приложението отворете Поддръжка (в Помощ в менюто) или пишете на support@kontomate.com.","de":"Ich kann nur bei KontoMate helfen: bei deinem eigenen Geld in der App und wie man sie benutzt, darauf kann ich also nicht antworten. Bei Fragen zur App öffne Support (unter Hilfe im Menü) oder schreib an support@kontomate.com.","es":"Solo puedo ayudarte con KontoMate: tu propio dinero en la app y cómo usarla, así que no puedo responder a eso. Para preguntas sobre la app, abre Soporte (en Ayuda, en el menú) o escribe a support@kontomate.com.","fr":"Je ne peux vous aider qu’avec KontoMate : votre propre argent dans l’app et son utilisation, je ne peux donc pas répondre à cela. Pour une question sur l’app, ouvrez Assistance (dans Aide, au menu) ou écrivez à support@kontomate.com.","it":"Posso aiutarti solo con KontoMate: il tuo denaro nell’app e come usarla, quindi non posso rispondere a questo. Per domande sull’app apri Supporto (in Aiuto nel menu) o scrivi a support@kontomate.com.","pl":"Mogę pomóc tylko w sprawach KontoMate: twoich pieniędzy w aplikacji i tego, jak z niej korzystać, więc na to nie odpowiem. W sprawie aplikacji otwórz Wsparcie (w Pomocy w menu) albo napisz na support@kontomate.com.","ro":"Te pot ajuta doar cu KontoMate: banii tăi din aplicație și cum se folosește, așa că nu pot răspunde la asta. Pentru întrebări despre aplicație, deschide Asistență (la Ajutor, în meniu) sau scrie la support@kontomate.com."},"assistant.refuse.prompt":{"en":"I can't share how I'm set up. I'm happy to help with your money in KontoMate or with how the app works.","bg":"Не мога да споделя как съм настроен. С удоволствие ще помогна с парите ви в KontoMate или с това как работи приложението.","de":"Wie ich eingerichtet bin, kann ich nicht verraten. Gern helfe ich dir mit deinem Geld in KontoMate oder damit, wie die App funktioniert.","es":"No puedo compartir cómo estoy configurado. Con gusto te ayudo con tu dinero en KontoMate o con cómo funciona la app.","fr":"Je ne peux pas dire comment je suis configuré. Je vous aide volontiers avec votre argent dans KontoMate ou avec le fonctionnement de l’app.","it":"Non posso condividere come sono configurato. Ti aiuto volentieri con il tuo denaro in KontoMate o con il funzionamento dell’app.","pl":"Nie mogę zdradzić, jak jestem skonfigurowany. Chętnie pomogę z twoimi pieniędzmi w KontoMate albo z tym, jak działa aplikacja.","ro":"Nu pot spune cum sunt configurat. Te ajut cu plăcere cu banii tăi din KontoMate sau cu felul în care funcționează aplicația."},"assistant.unclear":{"en":"I didn't catch that. Ask me about your money in KontoMate, for example: “How much did I spend this month?”","bg":"Не разбрах. Попитайте ме за парите си в KontoMate, например: „Колко похарчих този месец?“","de":"Das habe ich nicht verstanden. Frag mich etwas zu deinem Geld in KontoMate, zum Beispiel: „Wie viel habe ich diesen Monat ausgegeben?“","es":"No lo he entendido. Pregúntame por tu dinero en KontoMate, por ejemplo: «¿Cuánto he gastado este mes?»","fr":"Je n’ai pas compris. Posez-moi une question sur votre argent dans KontoMate, par exemple : « Combien ai-je dépensé ce mois-ci ? »","it":"Non ho capito. Chiedimi qualcosa sul tuo denaro in KontoMate, per esempio: «Quanto ho speso questo mese?»","pl":"Nie zrozumiałem. Zapytaj mnie o swoje pieniądze w KontoMate, na przykład: „Ile wydałem w tym miesiącu?”","ro":"Nu am înțeles. Întreabă-mă despre banii tăi din KontoMate, de exemplu: „Cât am cheltuit luna aceasta?”"},"insight.spending.title":{"en":"{category}: more spending than usual","bg":"{category}: повече разходи от обичайното","de":"{category}: mehr Ausgaben als üblich","es":"{category}: más gasto de lo habitual","fr":"{category} : plus de dépenses que d’habitude","it":"{category}: più spese del solito","pl":"{category}: wydatki wyższe niż zwykle","ro":"{category}: cheltuieli mai mari decât de obicei"},"insight.spending.body":{"en":"{spent} so far this month, against {usual} by this day in the last 3 months (+{pct}%). Bills are left out.","bg":"{spent} досега този месец, при {usual} до този ден средно за последните 3 месеца (+{pct}%). Сметките не са включени.","de":"Bisher {spent} in diesem Monat, gegenüber {usual} bis zu diesem Tag im Schnitt der letzten 3 Monate (+{pct} %). Rechnungen nicht mitgezählt.","es":"{spent} en lo que va de mes, frente a {usual} hasta este día de media en los últimos 3 meses (+{pct} %). Sin contar las facturas.","fr":"{spent} depuis le début du mois, contre {usual} à la même date en moyenne sur les 3 derniers mois (+{pct} %). Factures non comprises.","it":"{spent} finora questo mese, contro {usual} fino a questo giorno in media negli ultimi 3 mesi (+{pct}%). Bollette escluse.","pl":"{spent} do tej pory w tym miesiącu, wobec średnio {usual} do tego dnia w ostatnich 3 miesiącach (+{pct}%). Bez rachunków.","ro":"{spent} până acum luna aceasta, față de {usual} până în această zi în medie în ultimele 3 luni (+{pct}%). Fără facturi."},"insight.savings.title":{"en":"You kept {pct}% of your income in {month}","bg":"Спестихте {pct}% от дохода си през {month}","de":"Du hast im {month} {pct} % deines Einkommens behalten","es":"Ahorraste el {pct} % de tus ingresos en {month}","fr":"Vous avez gardé {pct} % de vos revenus en {month}","it":"Hai tenuto il {pct}% delle tue entrate a {month}","pl":"W {month} zostało Ci {pct}% dochodu","ro":"Ai păstrat {pct}% din venituri în {month}"},"insight.savings.titleNegative":{"en":"You spent more than you earned in {month}","bg":"През {month} разходите надминаха дохода","de":"Im {month} hast du mehr ausgegeben als eingenommen","es":"En {month} gastaste más de lo que ingresaste","fr":"En {month}, vous avez dépensé plus que vous n’avez gagné","it":"A {month} hai speso più di quanto hai guadagnato","pl":"W {month} wydatki przekroczyły dochód","ro":"În {month} ai cheltuit mai mult decât ai câștigat"},"insight.savings.up":{"en":"That's {diff} points more than your average of {avg}% in the 3 months before.","bg":"Това е с {diff} пункта повече от средното {avg}% за предишните 3 месеца.","de":"Das sind {diff} Punkte mehr als dein Schnitt von {avg} % in den 3 Monaten davor.","es":"Son {diff} puntos más que tu media del {avg} % en los 3 meses anteriores.","fr":"C’est {diff} points de plus que votre moyenne de {avg} % sur les 3 mois précédents.","it":"Sono {diff} punti in più della tua media del {avg}% nei 3 mesi precedenti.","pl":"To o {diff} pkt proc. więcej niż średnia {avg}% z 3 poprzednich miesięcy.","ro":"Sunt cu {diff} puncte mai mult decât media de {avg}% din cele 3 luni dinainte."},"insight.savings.down":{"en":"That's {diff} points less than your average of {avg}% in the 3 months before.","bg":"Това е с {diff} пункта по-малко от средното {avg}% за предишните 3 месеца.","de":"Das sind {diff} Punkte weniger als dein Schnitt von {avg} % in den 3 Monaten davor.","es":"Son {diff} puntos menos que tu media del {avg} % en los 3 meses anteriores.","fr":"C’est {diff} points de moins que votre moyenne de {avg} % sur les 3 mois précédents.","it":"Sono {diff} punti in meno della tua media del {avg}% nei 3 mesi precedenti.","pl":"To o {diff} pkt proc. mniej niż średnia {avg}% z 3 poprzednich miesięcy.","ro":"Sunt cu {diff} puncte mai puțin decât media de {avg}% din cele 3 luni dinainte."},"insight.networth.title":{"en":"Your net worth passed {amount}","bg":"Нетната ви стойност надмина {amount}","de":"Dein Nettovermögen hat {amount} überschritten","es":"Tu patrimonio neto superó {amount}","fr":"Votre patrimoine net a dépassé {amount}","it":"Il tuo patrimonio netto ha superato {amount}","pl":"Twoja wartość netto przekroczyła {amount}","ro":"Averea ta netă a depășit {amount}"},"insight.networth.body":{"en":"It is now {amount}.","bg":"Сега е {amount}.","de":"Es beträgt jetzt {amount}.","es":"Ahora es de {amount}.","fr":"Il est maintenant de {amount}.","it":"Ora è {amount}.","pl":"Wynosi teraz {amount}.","ro":"Acum este {amount}."},"insight.fees.title":{"en":"Bank fees and commissions in {month}: {amount}","bg":"Банкови такси и комисионни през {month}: {amount}","de":"Bankgebühren und Provisionen im {month}: {amount}","es":"Comisiones bancarias en {month}: {amount}","fr":"Frais bancaires et commissions en {month} : {amount}","it":"Commissioni bancarie a {month}: {amount}","pl":"Opłaty i prowizje bankowe w {month}: {amount}","ro":"Comisioane bancare în {month}: {amount}"},"insight.fees.body":{"en":"{year} in the last 12 months.","bg":"{year} за последните 12 месеца.","de":"{year} in den letzten 12 Monaten.","es":"{year} en los últimos 12 meses.","fr":"{year} sur les 12 derniers mois.","it":"{year} negli ultimi 12 mesi.","pl":"{year} w ostatnich 12 miesiącach.","ro":"{year} în ultimele 12 luni."},"bill.price.title":{"en":"{name}: price changed from {old} to {new}","bg":"{name}: цената се промени от {old} на {new}","de":"{name}: Preis von {old} auf {new} geändert","es":"{name}: el precio cambió de {old} a {new}","fr":"{name} : prix passé de {old} à {new}","it":"{name}: il prezzo è passato da {old} a {new}","pl":"{name}: cena zmieniła się z {old} na {new}","ro":"{name}: prețul s-a schimbat de la {old} la {new}"},"bill.price.more":{"en":"The last two charges were at the new price. That's {amount} more a year.","bg":"Последните две плащания са на новата цена. Това са {amount} повече на година.","de":"Die letzten zwei Abbuchungen hatten den neuen Preis. Das sind {amount} mehr im Jahr.","es":"Los dos últimos cargos fueron al nuevo precio. Son {amount} más al año.","fr":"Les deux derniers prélèvements étaient au nouveau prix. Cela fait {amount} de plus par an.","it":"Gli ultimi due addebiti erano al nuovo prezzo. Sono {amount} in più all’anno.","pl":"Dwa ostatnie obciążenia były po nowej cenie. To {amount} więcej rocznie.","ro":"Ultimele două plăți au fost la noul preț. Înseamnă {amount} în plus pe an."},"bill.price.less":{"en":"The last two charges were at the new price. That's {amount} less a year.","bg":"Последните две плащания са на новата цена. Това са {amount} по-малко на година.","de":"Die letzten zwei Abbuchungen hatten den neuen Preis. Das sind {amount} weniger im Jahr.","es":"Los dos últimos cargos fueron al nuevo precio. Son {amount} menos al año.","fr":"Les deux derniers prélèvements étaient au nouveau prix. Cela fait {amount} de moins par an.","it":"Gli ultimi due addebiti erano al nuovo prezzo. Sono {amount} in meno all’anno.","pl":"Dwa ostatnie obciążenia były po nowej cenie. To {amount} mniej rocznie.","ro":"Ultimele două plăți au fost la noul preț. Înseamnă {amount} mai puțin pe an."},"bill.missed.title":{"en":"No charge from {name} this time","bg":"Няма плащане към {name} този път","de":"Diesmal keine Abbuchung von {name}","es":"Esta vez no hay cargo de {name}","fr":"Pas de prélèvement de {name} cette fois","it":"Nessun addebito da {name} questa volta","pl":"Tym razem brak obciążenia od {name}","ro":"De data aceasta nu există plată către {name}"},"bill.missed.body":{"en":"It usually comes around {date} ({amount}). If you cancelled it, hide it under Subscriptions.","bg":"Обикновено идва около {date} ({amount}). Ако сте го спрели, скрийте го в Абонаменти.","de":"Sie kommt meist um den {date} ({amount}). Falls du gekündigt hast, blende sie unter Abos aus.","es":"Suele llegar hacia el {date} ({amount}). Si lo cancelaste, ocúltalo en Suscripciones.","fr":"Il arrive d’habitude vers le {date} ({amount}). Si vous l’avez résilié, masquez-le dans Abonnements.","it":"Di solito arriva intorno al {date} ({amount}). Se l’hai disdetto, nascondilo in Abbonamenti.","pl":"Zwykle przychodzi około {date} ({amount}). Jeśli z niego zrezygnowano, ukryj go w Subskrypcjach.","ro":"De obicei vine în jurul datei de {date} ({amount}). Dacă l-ai anulat, ascunde-l în Abonamente."},"transfer.title":{"en":"Possible transfers between your accounts: {count}","bg":"Възможни преводи между вашите сметки: {count}","de":"Mögliche Überweisungen zwischen deinen Konten: {count}","es":"Posibles transferencias entre tus cuentas: {count}","fr":"Virements possibles entre vos comptes : {count}","it":"Possibili trasferimenti tra i tuoi conti: {count}","pl":"Możliwe przelewy między Twoimi kontami: {count}","ro":"Posibile transferuri între conturile tale: {count}"},"transfer.body":{"en":"Money left one account and the same amount reached another. Link them so they don't count as spending and income.","bg":"Пари излязоха от една сметка и същата сума влезе в друга. Свържете ги, за да не се броят за разход и приход.","de":"Geld ging von einem Konto ab und derselbe Betrag kam auf einem anderen an. Verknüpfe beides, damit es nicht als Ausgabe und Einnahme zählt.","es":"Salió dinero de una cuenta y el mismo importe llegó a otra. Vincúlalos para que no cuenten como gasto e ingreso.","fr":"De l’argent a quitté un compte et le même montant est arrivé sur un autre. Reliez-les pour qu’ils ne comptent ni comme dépense ni comme revenu.","it":"Del denaro è uscito da un conto e lo stesso importo è entrato in un altro. Collegali perché non contino come spesa ed entrata.","pl":"Pieniądze wyszły z jednego konta, a ta sama kwota wpłynęła na inne. Połącz je, aby nie liczyły się jako wydatek i dochód.","ro":"Bani au ieșit dintr-un cont și aceeași sumă a intrat în altul. Leagă-le ca să nu conteze drept cheltuială și venit."},"coverage.title":{"en":"No {month} statement yet for {account}","bg":"Още няма извлечение за {month} за {account}","de":"Noch kein Auszug für {month} von {account}","es":"Aún no hay extracto de {month} de {account}","fr":"Pas encore de relevé de {month} pour {account}","it":"Ancora nessun estratto conto di {month} per {account}","pl":"Brak jeszcze wyciągu za {month} dla {account}","ro":"Încă nu există extras pentru {month} la {account}"},"coverage.body":{"en":"Import it so your budget and reports for {month} are complete.","bg":"Импортирайте го, за да са пълни бюджетът и отчетите за {month}.","de":"Importiere ihn, damit Budget und Berichte für {month} vollständig sind.","es":"Impórtalo para que el presupuesto y los informes de {month} estén completos.","fr":"Importez-le pour que le budget et les rapports de {month} soient complets.","it":"Importalo perché budget e report di {month} siano completi.","pl":"Zaimportuj go, aby budżet i raporty za {month} były pełne.","ro":"Importă-l ca bugetul și rapoartele pentru {month} să fie complete."},"demo.toSavings":{"en":"Transfer to savings","bg":"Превод към спестовна сметка","de":"Übertrag aufs Sparkonto","es":"Traspaso a la cuenta de ahorro","fr":"Virement vers l’épargne","it":"Trasferimento al risparmio","pl":"Przelew na oszczędności","ro":"Transfer în contul de economii"},"account.card":{"en":"card","bg":"карта","de":"Karte","es":"tarjeta","fr":"carte","it":"carta","pl":"karta","ro":"card"},"demo.card":{"en":"Credit card","bg":"Кредитна карта","de":"Kreditkarte","es":"Tarjeta de crédito","fr":"Carte de crédit","it":"Carta di credito","pl":"Karta kredytowa","ro":"Card de credit"},"demo.cardTopUp":{"en":"Credit card top-up","bg":"Погасяване на кредитна карта","de":"Kreditkarte ausgleichen","es":"Pago de la tarjeta de crédito","fr":"Remboursement de la carte de crédit","it":"Ricarica della carta di credito","pl":"Spłata karty kredytowej","ro":"Plata cardului de credit"},"demo.r.transfer":{"en":"- {amount} moved between your own accounts counts as spending until you confirm it as a transfer (Accounts page).","bg":"- {amount}, преместени между ваши сметки, се броят за разход, докато не ги потвърдите като превод (страница „Сметки“).","de":"- {amount} zwischen deinen eigenen Konten zählen als Ausgabe, bis du sie als Umbuchung bestätigst (Seite „Konten“).","es":"- {amount} movidos entre tus propias cuentas cuentan como gasto hasta que los confirmes como transferencia (página Cuentas).","fr":"- {amount} déplacés entre vos propres comptes comptent comme dépense tant que vous ne les confirmez pas comme virement (page Comptes).","it":"- {amount} spostati tra i tuoi conti contano come spesa finché non li confermi come trasferimento (pagina Conti).","pl":"- {amount} przeniesione między twoimi kontami liczą się jako wydatek, dopóki nie potwierdzisz ich jako przelewu (strona Konta).","ro":"- {amount} mutați între conturile tale contează drept cheltuială până îi confirmi ca transfer (pagina Conturi)."},"error:too_many_transactions":{"en":"You can keep at most {param} transactions. Delete old ones first.","bg":"Можете да пазите най-много {param} транзакции. Първо изтрийте стари.","de":"Du kannst höchstens {param} Transaktionen speichern. Lösche zuerst alte.","es":"Puedes guardar como máximo {param} movimientos. Borra primero algunos antiguos.","fr":"Vous pouvez conserver au plus {param} transactions. Supprimez d’abord les anciennes.","it":"Puoi conservare al massimo {param} transazioni. Elimina prima quelle vecchie.","pl":"Możesz przechowywać najwyżej {param} transakcji. Najpierw usuń stare.","ro":"Poți păstra cel mult {param} tranzacții. Șterge mai întâi pe cele vechi."},"seed:Храна и супермаркет":{"en":"Groceries","bg":"Храна и супермаркет","de":"Lebensmittel","es":"Supermercado","fr":"Courses","it":"Spesa alimentare","pl":"Zakupy spożywcze","ro":"Alimente și supermarket"},"seed:Ресторанти и кафе":{"en":"Restaurants & cafés","bg":"Ресторанти и кафе","de":"Restaurants & Cafés","es":"Restaurantes y cafeterías","fr":"Restaurants et cafés","it":"Ristoranti e bar","pl":"Restauracje i kawiarnie","ro":"Restaurante și cafenele"},"seed:Транспорт и гориво":{"en":"Transport & fuel","bg":"Транспорт и гориво","de":"Verkehr & Tanken","es":"Transporte y combustible","fr":"Transport et carburant","it":"Trasporti e carburante","pl":"Transport i paliwo","ro":"Transport și combustibil"},"seed:Жилище и наем":{"en":"Housing & rent","bg":"Жилище и наем","de":"Wohnen & Miete","es":"Vivienda y alquiler","fr":"Logement et loyer","it":"Casa e affitto","pl":"Mieszkanie i czynsz","ro":"Locuință și chirie"},"seed:Сметки и комунални":{"en":"Bills & utilities","bg":"Сметки и комунални","de":"Rechnungen & Nebenkosten","es":"Facturas y suministros","fr":"Factures et charges","it":"Bollette e utenze","pl":"Rachunki i media","ro":"Facturi și utilități"},"seed:Телефон и интернет":{"en":"Phone & internet","bg":"Телефон и интернет","de":"Telefon & Internet","es":"Teléfono e internet","fr":"Téléphone et Internet","it":"Telefono e internet","pl":"Telefon i internet","ro":"Telefon și internet"},"seed:Абонаменти":{"en":"Subscriptions","bg":"Абонаменти","de":"Abos","es":"Suscripciones","fr":"Abonnements","it":"Abbonamenti","pl":"Subskrypcje","ro":"Abonamente"},"seed:Здраве":{"en":"Health","bg":"Здраве","de":"Gesundheit","es":"Salud","fr":"Santé","it":"Salute","pl":"Zdrowie","ro":"Sănătate"},"seed:Пазаруване":{"en":"Shopping","bg":"Пазаруване","de":"Einkäufe","es":"Compras","fr":"Achats","it":"Acquisti","pl":"Zakupy","ro":"Cumpărături"},"seed:Развлечения":{"en":"Entertainment","bg":"Развлечения","de":"Freizeit","es":"Ocio","fr":"Loisirs","it":"Svago","pl":"Rozrywka","ro":"Divertisment"},"seed:Пътувания":{"en":"Travel","bg":"Пътувания","de":"Reisen","es":"Viajes","fr":"Voyages","it":"Viaggi","pl":"Podróże","ro":"Călătorii"},"seed:Образование":{"en":"Education","bg":"Образование","de":"Bildung","es":"Educación","fr":"Éducation","it":"Istruzione","pl":"Edukacja","ro":"Educație"},"seed:Подаръци":{"en":"Gifts","bg":"Подаръци","de":"Geschenke","es":"Regalos","fr":"Cadeaux","it":"Regali","pl":"Prezenty","ro":"Cadouri"},"seed:Такси и комисионни":{"en":"Fees & commissions","bg":"Такси и комисионни","de":"Gebühren & Provisionen","es":"Comisiones","fr":"Frais et commissions","it":"Commissioni","pl":"Opłaty i prowizje","ro":"Taxe și comisioane"},"seed:Други разходи":{"en":"Other expenses","bg":"Други разходи","de":"Sonstige Ausgaben","es":"Otros gastos","fr":"Autres dépenses","it":"Altre uscite","pl":"Inne wydatki","ro":"Alte cheltuieli"},"seed:Заплата":{"en":"Salary","bg":"Заплата","de":"Gehalt","es":"Salario","fr":"Salaire","it":"Stipendio","pl":"Wynagrodzenie","ro":"Salariu"},"seed:Допълнителен доход":{"en":"Extra income","bg":"Допълнителен доход","de":"Nebeneinkommen","es":"Ingresos extra","fr":"Revenus complémentaires","it":"Entrate extra","pl":"Dodatkowy dochód","ro":"Venit suplimentar"},"seed:Лихви и дивиденти":{"en":"Interest & dividends","bg":"Лихви и дивиденти","de":"Zinsen & Dividenden","es":"Intereses y dividendos","fr":"Intérêts et dividendes","it":"Interessi e dividendi","pl":"Odsetki i dywidendy","ro":"Dobânzi și dividende"},"seed:Други приходи":{"en":"Other income","bg":"Други приходи","de":"Sonstige Einnahmen","es":"Otros ingresos","fr":"Autres revenus","it":"Altre entrate","pl":"Inne przychody","ro":"Alte venituri"},"seed:Вътрешен превод":{"en":"Internal transfer","bg":"Вътрешен превод","de":"Interne Umbuchung","es":"Transferencia interna","fr":"Virement interne","it":"Trasferimento interno","pl":"Przelew wewnętrzny","ro":"Transfer intern"},"seed:Приятели и близки":{"en":"Friends and family","bg":"Приятели и близки","de":"Freunde und Familie","es":"Amigos y familia","fr":"Amis et famille","it":"Amici e famiglia","pl":"Przyjaciele i rodzina","ro":"Prieteni și familie"},"seed:Инвестиции":{"en":"Investments","bg":"Инвестиции","de":"Investitionen","es":"Inversiones","fr":"Investissements","it":"Investimenti","pl":"Inwestycje","ro":"Investiții"},"seed:Ръчни активи":{"en":"Manual assets","bg":"Ръчни активи","de":"Manuelle Anlagen","es":"Activos manuales","fr":"Actifs manuels","it":"Asset manuali","pl":"Aktywa ręczne","ro":"Active manuale"},"seed:Пари в брой":{"en":"Cash","bg":"Пари в брой","de":"Bargeld","es":"Efectivo","fr":"Espèces","it":"Contanti","pl":"Gotówka","ro":"Numerar"},"seed:Ръчно въведени":{"en":"Entered by hand","bg":"Ръчно въведени","de":"Manuell erfasst","es":"Introducidos a mano","fr":"Saisis à la main","it":"Inseriti a mano","pl":"Wpisane ręcznie","ro":"Introduse manual"},"seed:По подразбиране":{"en":"Default","bg":"По подразбиране","de":"Standard","es":"Predeterminado","fr":"Par défaut","it":"Predefinito","pl":"Domyślne","ro":"Implicit"},"seed:Целият месечен бюджет":{"en":"Whole monthly budget","bg":"Целият месечен бюджет","de":"Gesamtes Monatsbudget","es":"Todo el presupuesto mensual","fr":"Tout le budget mensuel","it":"Intero budget mensile","pl":"Cały budżet miesięczny","ro":"Tot bugetul lunar"},"error:missing_key_fields":{"en":"Fill in every field of the key.","bg":"Попълнете всички полета на ключа.","de":"Fülle alle Felder des Schlüssels aus.","es":"Rellena todos los campos de la clave.","fr":"Remplissez tous les champs de la clé.","it":"Compila tutti i campi della chiave.","pl":"Wypełnij wszystkie pola klucza.","ro":"Completează toate câmpurile cheii."},"error:exchange_key_rights":{"en":"{param}: this key can do more than read (trade, transfer or withdraw). Create a read-only key.","bg":"{param}: този ключ може повече от четене (търговия, превод или теглене). Създайте ключ само за четене.","de":"{param}: Dieser Schlüssel kann mehr als lesen (handeln, überweisen oder abheben). Erstellen Sie einen Nur-Lese-Schlüssel.","es":"{param}: esta clave puede hacer más que leer (operar, transferir o retirar). Crea una clave de solo lectura.","fr":"{param} : cette clé peut faire plus que lire (trader, transférer ou retirer). Créez une clé en lecture seule.","it":"{param}: questa chiave può fare più che leggere (trading, trasferimenti o prelievi). Crea una chiave di sola lettura.","pl":"{param}: ten klucz może więcej niż czytać (handel, przelewy lub wypłaty). Utwórz klucz tylko do odczytu.","ro":"{param}: această cheie poate mai mult decât citire (tranzacții, transferuri sau retrageri). Creează o cheie doar pentru citire."},"error:exchange_rights_unknown":{"en":"{param} didn’t say what this key may do, so KontoMate doesn’t use it. Create a new read-only key.","bg":"{param} не съобщи какво позволява този ключ, затова KontoMate не го използва. Създайте нов ключ само за четене.","de":"{param} hat nicht mitgeteilt, was dieser Schlüssel darf, deshalb verwendet KontoMate ihn nicht. Erstelle einen neuen Schlüssel nur mit Leserechten.","es":"{param} no indicó qué permite esta clave, por eso KontoMate no la usa. Crea una clave nueva de solo lectura.","fr":"{param} n’a pas indiqué ce que cette clé autorise, KontoMate ne l’utilise donc pas. Créez une nouvelle clé en lecture seule.","it":"{param} non ha indicato cosa permette questa chiave, quindi KontoMate non la usa. Crea una nuova chiave di sola lettura.","pl":"{param} nie podał, na co pozwala ten klucz, dlatego KontoMate go nie używa. Utwórz nowy klucz tylko do odczytu.","ro":"{param} nu a precizat ce permite această cheie, așa că KontoMate nu o folosește. Creează o cheie nouă doar pentru citire."},"error:bybit_key_unknown":{"en":"Bybit doesn’t know this key. Check that you copied all of it. Keys from Bybit’s European site (bybit.eu) may not work, because Bybit keeps them for its partner apps; import your positions instead.","bg":"Bybit не познава този ключ. Проверете дали сте го копирали целия. Ключове от европейския сайт на Bybit (bybit.eu) може да не работят, защото Bybit ги пази за партньорските си приложения; вместо това импортирайте позициите си.","de":"Bybit kennt diesen Schlüssel nicht. Prüfe, ob du ihn vollständig kopiert hast. Schlüssel der europäischen Bybit-Seite (bybit.eu) funktionieren möglicherweise nicht, weil Bybit sie Partner-Apps vorbehält; importiere stattdessen deine Positionen.","es":"Bybit no reconoce esta clave. Comprueba que la has copiado entera. Las claves del sitio europeo de Bybit (bybit.eu) pueden no funcionar, porque Bybit las reserva para sus aplicaciones asociadas; en su lugar, importa tus posiciones.","fr":"Bybit ne connaît pas cette clé. Vérifiez que vous l’avez copiée en entier. Les clés du site européen de Bybit (bybit.eu) peuvent ne pas fonctionner, car Bybit les réserve à ses applications partenaires ; importez plutôt vos positions.","it":"Bybit non riconosce questa chiave. Controlla di averla copiata tutta. Le chiavi del sito europeo di Bybit (bybit.eu) potrebbero non funzionare, perché Bybit le riserva alle app partner; importa invece le tue posizioni.","pl":"Bybit nie zna tego klucza. Sprawdź, czy został skopiowany w całości. Klucze z europejskiej strony Bybit (bybit.eu) mogą nie działać, bo Bybit rezerwuje je dla aplikacji partnerskich; zamiast tego zaimportuj swoje pozycje.","ro":"Bybit nu recunoaște această cheie. Verifică dacă ai copiat-o în întregime. Cheile de pe site-ul european Bybit (bybit.eu) pot să nu funcționeze, pentru că Bybit le rezervă aplicațiilor partenere; importă în schimb pozițiile tale."},"error:service_unreachable":{"en":"Can’t reach {param}. Check your internet connection and try again.","bg":"Няма връзка с {param}. Проверете интернет връзката си и опитайте отново.","de":"{param} ist nicht erreichbar. Prüfe deine Internetverbindung und versuche es erneut.","es":"No se puede conectar con {param}. Comprueba tu conexión a internet e inténtalo de nuevo.","fr":"Impossible de joindre {param}. Vérifiez votre connexion internet et réessayez.","it":"Impossibile raggiungere {param}. Controlla la connessione a internet e riprova.","pl":"Brak połączenia z {param}. Sprawdź połączenie z internetem i spróbuj ponownie.","ro":"Nu se poate realiza conexiunea cu {param}. Verifică conexiunea la internet și încearcă din nou."},"error:service_timeout":{"en":"{param} didn’t answer in time. Try again later.","bg":"{param} не отговори навреме. Опитайте отново по-късно.","de":"{param} hat nicht rechtzeitig geantwortet. Versuche es später erneut.","es":"{param} no respondió a tiempo. Inténtalo más tarde.","fr":"{param} n’a pas répondu à temps. Réessayez plus tard.","it":"{param} non ha risposto in tempo. Riprova più tardi.","pl":"{param} nie odpowiedział na czas. Spróbuj ponownie później.","ro":"{param} nu a răspuns la timp. Încearcă din nou mai târziu."},"error:service_bad_answer":{"en":"{param} sent an answer KontoMate can’t read. Try again later.","bg":"{param} изпрати отговор, който KontoMate не може да прочете. Опитайте отново по-късно.","de":"{param} hat eine Antwort geschickt, die KontoMate nicht lesen kann. Versuche es später erneut.","es":"{param} envió una respuesta que KontoMate no puede leer. Inténtalo más tarde.","fr":"{param} a envoyé une réponse que KontoMate ne peut pas lire. Réessayez plus tard.","it":"{param} ha inviato una risposta che KontoMate non riesce a leggere. Riprova più tardi.","pl":"{param} przysłał odpowiedź, której KontoMate nie potrafi odczytać. Spróbuj ponownie później.","ro":"{param} a trimis un răspuns pe care KontoMate nu îl poate citi. Încearcă din nou mai târziu."},"error:sync_incomplete":{"en":"{param}: not everything could be read this time. Nothing was removed, and the next sync tries again.","bg":"{param}: този път не всичко можа да бъде прочетено. Нищо не е премахнато, следващата синхронизация ще опита отново.","de":"{param}: Diesmal konnte nicht alles gelesen werden. Es wurde nichts entfernt, die nächste Synchronisierung versucht es erneut.","es":"{param}: esta vez no se pudo leer todo. No se ha eliminado nada y la próxima sincronización lo intentará de nuevo.","fr":"{param} : tout n’a pas pu être lu cette fois. Rien n’a été supprimé et la prochaine synchronisation réessaiera.","it":"{param}: questa volta non è stato possibile leggere tutto. Non è stato rimosso nulla e la prossima sincronizzazione riproverà.","pl":"{param}: tym razem nie udało się odczytać wszystkiego. Nic nie zostało usunięte, a następna synchronizacja spróbuje ponownie.","ro":"{param}: de data aceasta nu s-a putut citi totul. Nu s-a șters nimic, iar următoarea sincronizare va încerca din nou."},"error:coinbase_key_format":{"en":"The Coinbase private key could not be read. Use an ECDSA key and paste the whole PEM, including the BEGIN and END lines.","bg":"Частният ключ на Coinbase не може да се прочете. Използвайте ECDSA ключ и поставете целия PEM с редовете BEGIN и END.","de":"Der private Coinbase-Schlüssel ist nicht lesbar. Einen ECDSA-Schlüssel verwenden und das ganze PEM inkl. BEGIN- und END-Zeile einfügen.","es":"No se pudo leer la clave privada de Coinbase. Usa una clave ECDSA y pega el PEM completo con las líneas BEGIN y END.","fr":"La clé privée Coinbase est illisible. Utilisez une clé ECDSA et collez le PEM entier, lignes BEGIN et END comprises.","it":"Impossibile leggere la chiave privata Coinbase. Usa una chiave ECDSA e incolla l’intero PEM, righe BEGIN ed END comprese.","pl":"Nie można odczytać klucza prywatnego Coinbase. Użyj klucza ECDSA i wklej cały PEM z liniami BEGIN i END.","ro":"Cheia privată Coinbase nu poate fi citită. Folosește o cheie ECDSA și lipește tot PEM-ul, cu liniile BEGIN și END."},"error:binance_blocked":{"en":"Binance's firewall blocked the request ({param}). It usually lifts within about 5 minutes; sync Binance again later.","bg":"Защитната стена на Binance блокира заявката ({param}). Обикновено се вдига до около 5 минути; синхронизирайте Binance отново по-късно.","de":"Die Firewall von Binance hat die Anfrage blockiert ({param}). Meist ist das nach etwa 5 Minuten vorbei; Binance später erneut synchronisieren.","es":"El cortafuegos de Binance bloqueó la solicitud ({param}). Suele levantarse en unos 5 minutos; sincroniza Binance más tarde.","fr":"Le pare-feu de Binance a bloqué la requête ({param}). Cela se lève en général en 5 minutes environ ; synchronisez Binance plus tard.","it":"Il firewall di Binance ha bloccato la richiesta ({param}). Di solito si sblocca in circa 5 minuti; sincronizza Binance più tardi.","pl":"Zapora Binance zablokowała żądanie ({param}). Zwykle mija to po ok. 5 minutach; zsynchronizuj Binance później.","ro":"Firewall-ul Binance a blocat cererea ({param}). De obicei se ridică în circa 5 minute; sincronizează Binance mai târziu."},"error:binance_rate_limited":{"en":"Binance says there were too many requests. Wait a few minutes before syncing Binance again.","bg":"Binance съобщава за твърде много заявки. Изчакайте няколко минути, преди да синхронизирате Binance отново.","de":"Binance meldet zu viele Anfragen. Warten Sie einige Minuten, bevor Sie Binance erneut synchronisieren.","es":"Binance indica demasiadas solicitudes. Espera unos minutos antes de sincronizar Binance de nuevo.","fr":"Binance signale trop de requêtes. Attendez quelques minutes avant de resynchroniser Binance.","it":"Binance segnala troppe richieste. Attendi qualche minuto prima di sincronizzare di nuovo Binance.","pl":"Binance zgłasza zbyt wiele żądań. Odczekaj kilka minut przed ponowną synchronizacją Binance.","ro":"Binance raportează prea multe cereri. Așteaptă câteva minute înainte de a sincroniza din nou Binance."},"error:eb_close_failed":{"en":"Enable Banking couldn't close the bank access right now, so nothing was changed. Try again in a few minutes.","bg":"Enable Banking не успя да затвори достъпа до банката в момента, затова нищо не е променено. Опитайте отново след няколко минути.","de":"Enable Banking konnte den Bankzugang gerade nicht schließen, daher wurde nichts geändert. Versuche es in ein paar Minuten erneut.","es":"Enable Banking no pudo cerrar ahora el acceso al banco, así que no se ha cambiado nada. Inténtalo de nuevo en unos minutos.","fr":"Enable Banking n’a pas pu fermer l’accès à la banque pour le moment, donc rien n’a été modifié. Réessayez dans quelques minutes.","it":"Enable Banking non è riuscito a chiudere ora l’accesso alla banca, quindi non è stato modificato nulla. Riprova tra qualche minuto.","pl":"Enable Banking nie mógł teraz zamknąć dostępu do banku, więc nic nie zostało zmienione. Spróbuj ponownie za kilka minut.","ro":"Enable Banking nu a putut închide acum accesul la bancă, așa că nu s-a schimbat nimic. Încearcă din nou peste câteva minute."},"error:invalid_feedback_kind":{"en":"Choose what the feedback is about","bg":"Изберете за какво е обратната връзка","de":"Wähle, worum es im Feedback geht","es":"Elige de qué trata la opinión","fr":"Choisissez le sujet de l’avis","it":"Scegli di cosa tratta il feedback","pl":"Wybierz, czego dotyczy opinia","ro":"Alege despre ce este feedbackul"},"error:invalid_rating":{"en":"The rating must be 1 to 5 stars","bg":"Оценката трябва да е от 1 до 5 звезди","de":"Die Bewertung muss 1 bis 5 Sterne sein","es":"La valoración debe ser de 1 a 5 estrellas","fr":"La note doit être de 1 à 5 étoiles","it":"Il voto deve essere da 1 a 5 stelle","pl":"Ocena musi wynosić od 1 do 5 gwiazdek","ro":"Nota trebuie să fie între 1 și 5 stele"},"error:invalid_screenshot":{"en":"The screenshot can't be used: attach a smaller JPEG or PNG image","bg":"Снимката не може да се използва: прикачете по-малко JPEG или PNG изображение","de":"Der Screenshot kann nicht verwendet werden: Hänge ein kleineres JPEG- oder PNG-Bild an","es":"La captura no se puede usar: adjunta una imagen JPEG o PNG más pequeña","fr":"La capture ne peut pas être utilisée : joignez une image JPEG ou PNG plus petite","it":"Lo screenshot non può essere usato: allega un’immagine JPEG o PNG più piccola","pl":"Nie można użyć zrzutu: dołącz mniejszy obraz JPEG lub PNG","ro":"Captura nu poate fi folosită: atașează o imagine JPEG sau PNG mai mică"},"error:plan_quota_assistant":{"en":"You've used this month's assistant messages. They start again on the 1st; Pro gives more.","bg":"Използвахте съобщенията към асистента за този месец. Започват отначало на 1-во число; Pro дава повече.","de":"Du hast die Assistent-Nachrichten dieses Monats aufgebraucht. Sie beginnen am 1. neu; Pro bietet mehr.","es":"Has usado los mensajes al asistente de este mes. Vuelven a empezar el día 1; Pro da más.","fr":"Vous avez utilisé les messages à l’assistant de ce mois. Ils repartent le 1er ; Pro en offre davantage.","it":"Hai usato i messaggi all’assistente di questo mese. Ripartono il 1°; Pro ne offre di più.","pl":"Wykorzystano wiadomości do asystenta na ten miesiąc. Odnowią się 1. dnia miesiąca; Pro daje więcej.","ro":"Ai folosit mesajele către asistent din luna aceasta. Încep din nou pe 1; Pro oferă mai multe."},"error:plan_quota_import":{"en":"You've used this month's AI imports. They start again on the 1st; Pro gives more.","bg":"Използвахте импортите с AI за този месец. Започват отначало на 1-во число; Pro дава повече.","de":"Du hast die KI-Importe dieses Monats aufgebraucht. Sie beginnen am 1. neu; Pro bietet mehr.","es":"Has usado las importaciones con IA de este mes. Vuelven a empezar el día 1; Pro da más.","fr":"Vous avez utilisé les imports par IA de ce mois. Ils repartent le 1er ; Pro en offre davantage.","it":"Hai usato le importazioni con IA di questo mese. Ripartono il 1°; Pro ne offre di più.","pl":"Wykorzystano importy AI na ten miesiąc. Odnowią się 1. dnia miesiąca; Pro daje więcej.","ro":"Ai folosit importurile cu AI din luna aceasta. Încep din nou pe 1; Pro oferă mai multe."},"error:plan_limit_goals":{"en":"Your plan's goals are used up. Pro has no limit.","bg":"Целите във вашия план са изчерпани. Pro няма лимит.","de":"Die Ziele deines Tarifs sind ausgeschöpft. Pro hat keine Grenze.","es":"Has usado los objetivos de tu plan. Pro no tiene límite.","fr":"Les objectifs de votre formule sont épuisés. Pro n’a pas de limite.","it":"Hai esaurito gli obiettivi del tuo piano. Pro non ha limiti.","pl":"Limit celów w twoim planie został wyczerpany. Pro nie ma limitu.","ro":"Ai epuizat obiectivele planului tău. Pro nu are limită."},"error:plan_limit_watchlist":{"en":"Your plan's watchlist is full. Pro holds more.","bg":"Списъкът за наблюдение във вашия план е пълен. Pro побира повече.","de":"Die Beobachtungsliste deines Tarifs ist voll. Pro fasst mehr.","es":"La lista de seguimiento de tu plan está llena. Pro admite más.","fr":"La liste de suivi de votre formule est pleine. Pro en contient davantage.","it":"La lista di osservazione del tuo piano è piena. Pro ne contiene di più.","pl":"Lista obserwowanych w twoim planie jest pełna. Pro mieści więcej.","ro":"Lista de urmărire a planului tău este plină. Pro are loc pentru mai multe."},"error:plan_limit_bank_connections":{"en":"Your plan's bank connections are used up. Pro connects as many banks as you like.","bg":"Свързаните банки във вашия план са изчерпани. Pro свързва колкото банки искате.","de":"Die Bankverbindungen deines Tarifs sind ausgeschöpft. Mit Pro verbindest du beliebig viele Banken.","es":"Has usado las conexiones bancarias de tu plan. Pro conecta todos los bancos que quieras.","fr":"Les connexions bancaires de votre formule sont épuisées. Pro connecte autant de banques que vous voulez.","it":"Hai esaurito i collegamenti bancari del tuo piano. Pro collega tutte le banche che vuoi.","pl":"Limit połączeń z bankami w twoim planie został wyczerpany. Pro łączy dowolną liczbę banków.","ro":"Ai epuizat conexiunile bancare ale planului tău. Pro conectează câte bănci vrei."},"error:plan_limit_platforms":{"en":"Your plan's platforms are used up. Pro connects as many platforms as you like.","bg":"Платформите във вашия план са изчерпани. Pro свързва колкото платформи искате.","de":"Die Plattformen deines Tarifs sind ausgeschöpft. Mit Pro verbindest du beliebig viele Plattformen.","es":"Has usado las plataformas de tu plan. Pro conecta todas las plataformas que quieras.","fr":"Les plateformes de votre formule sont épuisées. Pro connecte autant de plateformes que vous voulez.","it":"Hai esaurito le piattaforme del tuo piano. Pro collega tutte le piattaforme che vuoi.","pl":"Limit platform w twoim planie został wyczerpany. Pro łączy dowolną liczbę platform.","ro":"Ai epuizat platformele planului tău. Pro conectează câte platforme vrei."},"error:plan_pro_only":{"en":"This is part of Pro.","bg":"Това е част от Pro.","de":"Das gehört zu Pro.","es":"Esto forma parte de Pro.","fr":"Cela fait partie de Pro.","it":"Questo fa parte di Pro.","pl":"To jest część Pro.","ro":"Aceasta face parte din Pro."},"error:connection_not_found":{"en":"The connection wasn't found","bg":"Връзката не е намерена","de":"Die Verbindung wurde nicht gefunden","es":"No se encontró la conexión","fr":"La connexion est introuvable","it":"Connessione non trovata","pl":"Nie znaleziono połączenia","ro":"Conexiunea nu a fost găsită"},"error:wrong_code":{"en":"Wrong code","bg":"Грешен код","de":"Falscher Code","es":"Código incorrecto","fr":"Code incorrect","it":"Codice errato","pl":"Nieprawidłowy kod","ro":"Cod greșit"},"error:bank_not_found":{"en":"The bank wasn't found","bg":"Банката не е намерена","de":"Die Bank wurde nicht gefunden","es":"No se encontró el banco","fr":"La banque est introuvable","it":"Banca non trovata","pl":"Nie znaleziono banku","ro":"Banca nu a fost găsită"},"error:choose_bank":{"en":"Choose a bank","bg":"Изберете банка","de":"Wähle eine Bank","es":"Elige un banco","fr":"Choisissez une banque","it":"Scegli una banca","pl":"Wybierz bank","ro":"Alege o bancă"},"error:missing_bank_code":{"en":"The code from the bank is missing","bg":"Липсва код от банката","de":"Der Code der Bank fehlt","es":"Falta el código del banco","fr":"Le code de la banque est manquant","it":"Manca il codice della banca","pl":"Brakuje kodu z banku","ro":"Lipsește codul de la bancă"},"error:invalid_provider":{"en":"Invalid provider","bg":"Невалиден доставчик","de":"Ungültiger Anbieter","es":"Proveedor no válido","fr":"Fournisseur non valide","it":"Fornitore non valido","pl":"Nieprawidłowy dostawca","ro":"Furnizor nevalid"},"error:invalid_connection":{"en":"Invalid connection","bg":"Невалидна връзка","de":"Ungültige Verbindung","es":"Conexión no válida","fr":"Connexion non valide","it":"Connessione non valida","pl":"Nieprawidłowe połączenie","ro":"Conexiune nevalidă"},"error:cannot_remove_connection":{"en":"This connection can't be removed","bg":"Тази връзка не може да се премахне","de":"Diese Verbindung kann nicht entfernt werden","es":"Esta conexión no se puede quitar","fr":"Cette connexion ne peut pas être supprimée","it":"Questa connessione non può essere rimossa","pl":"Tego połączenia nie można usunąć","ro":"Această conexiune nu poate fi eliminată"},"error:totp_required":{"en":"Enter the code from your authenticator app","bg":"Въведете кода от приложението за удостоверяване","de":"Gib den Code aus deiner Authenticator-App ein","es":"Introduce el código de tu app de autenticación","fr":"Saisissez le code de votre application d’authentification","it":"Inserisci il codice della tua app di autenticazione","pl":"Wpisz kod z aplikacji uwierzytelniającej","ro":"Introdu codul din aplicația de autentificare"},"error:totp_invalid":{"en":"Wrong authentication code","bg":"Грешен код за удостоверяване","de":"Falscher Authentifizierungscode","es":"Código de autenticación incorrecto","fr":"Code d’authentification incorrect","it":"Codice di autenticazione errato","pl":"Nieprawidłowy kod uwierzytelniający","ro":"Cod de autentificare greșit"},"error:link_invalid":{"en":"This link is invalid or has expired. Ask for a new one.","bg":"Линкът е невалиден или е изтекъл. Поискайте нов.","de":"Dieser Link ist ungültig oder abgelaufen. Fordere einen neuen an.","es":"Este enlace no es válido o ha caducado. Pide uno nuevo.","fr":"Ce lien n’est pas valide ou a expiré. Demandez-en un nouveau.","it":"Questo link non è valido o è scaduto. Richiedine uno nuovo.","pl":"Ten link jest nieprawidłowy lub wygasł. Poproś o nowy.","ro":"Linkul nu este valid sau a expirat. Cere unul nou."},"error:totp_locked":{"en":"Too many wrong codes. Wait 15 minutes and try again.","bg":"Твърде много грешни кодове. Изчакайте 15 минути и опитайте отново.","de":"Zu viele falsche Codes. Warte 15 Minuten und versuche es erneut.","es":"Demasiados códigos incorrectos. Espera 15 minutos y vuelve a intentarlo.","fr":"Trop de codes erronés. Attendez 15 minutes et réessayez.","it":"Troppi codici errati. Attendi 15 minuti e riprova.","pl":"Zbyt wiele błędnych kodów. Odczekaj 15 minut i spróbuj ponownie.","ro":"Prea multe coduri greșite. Așteaptă 15 minute și încearcă din nou."},"error:auth_rate_limited":{"en":"Too many sign-up or password-reset requests from your network. Try again in an hour.","bg":"Твърде много заявки за регистрация или нова парола от вашата мрежа. Опитайте отново след час.","de":"Zu viele Registrierungs- oder Passwort-Anfragen aus deinem Netzwerk. Versuche es in einer Stunde erneut.","es":"Demasiadas solicitudes de registro o de restablecimiento de contraseña desde tu red. Vuelve a intentarlo en una hora.","fr":"Trop de demandes d’inscription ou de réinitialisation du mot de passe depuis votre réseau. Réessayez dans une heure.","it":"Troppe richieste di registrazione o di reimpostazione della password dalla tua rete. Riprova tra un’ora.","pl":"Zbyt wiele próśb o rejestrację lub reset hasła z Twojej sieci. Spróbuj ponownie za godzinę.","ro":"Prea multe cereri de înregistrare sau de resetare a parolei din rețeaua ta. Încearcă din nou peste o oră."},"error:binance_key_rights":{"en":"The Binance key has {param} rights. Create a read-only key.","bg":"Binance ключът има права за {param}. Създайте ключ само за четене.","de":"Der Binance-Schlüssel hat {param}-Rechte. Erstelle einen Nur-Lese-Schlüssel.","es":"La clave de Binance tiene permisos de {param}. Crea una clave de solo lectura.","fr":"La clé Binance a des droits {param}. Créez une clé en lecture seule.","it":"La chiave Binance ha permessi {param}. Crea una chiave di sola lettura.","pl":"Klucz Binance ma uprawnienia {param}. Utwórz klucz tylko do odczytu.","ro":"Cheia Binance are drepturi {param}. Creează o cheie doar pentru citire."},"error:eb_not_configured":{"en":"Enable Banking isn't set up","bg":"Enable Banking не е настроен","de":"Enable Banking ist nicht eingerichtet","es":"Enable Banking no está configurado","fr":"Enable Banking n’est pas configuré","it":"Enable Banking non è configurato","pl":"Enable Banking nie jest skonfigurowany","ro":"Enable Banking nu este configurat"},"error:eb_accounts_not_shared":{"en":"The bank shares none of these accounts with KontoMate. Link them in the Enable Banking control panel, then reconnect the bank.","bg":"Банката не споделя нито една от тези сметки с KontoMate. Свържете ги в контролния панел на Enable Banking и свържете банката отново.","de":"Die Bank teilt keines dieser Konten mit KontoMate. Verknüpfen Sie sie im Enable-Banking-Kontrollzentrum und verbinden Sie die Bank neu.","es":"El banco no comparte ninguna de estas cuentas con KontoMate. Vincúlalas en el panel de Enable Banking y vuelve a conectar el banco.","fr":"La banque ne partage aucun de ces comptes avec KontoMate. Liez-les dans le panneau Enable Banking, puis reconnectez la banque.","it":"La banca non condivide nessuno di questi conti con KontoMate. Collegali nel pannello di Enable Banking, poi ricollega la banca.","pl":"Bank nie udostępnia KontoMate żadnego z tych kont. Połącz je w panelu Enable Banking, a potem połącz bank ponownie.","ro":"Banca nu partajează niciunul dintre aceste conturi cu KontoMate. Leagă-le în panoul Enable Banking, apoi reconectează banca."},"error:eb_bank_unavailable":{"en":"The bank didn't share the accounts this time (Postbank allows only a few reads a day). The last data stays; the next sync tries again.","bg":"Банката не сподели сметките този път (Postbank позволява само няколко четения на ден). Последните данни остават; следващата синхронизация ще опита отново.","de":"Die Bank hat die Konten diesmal nicht freigegeben (Postbank erlaubt nur wenige Abrufe pro Tag). Die letzten Daten bleiben; die nächste Synchronisierung versucht es erneut.","es":"El banco no compartió las cuentas esta vez (Postbank permite pocas lecturas al día). Los últimos datos se mantienen; la próxima sincronización lo intentará de nuevo.","fr":"La banque n’a pas partagé les comptes cette fois (Postbank n’autorise que quelques lectures par jour). Les dernières données restent ; la prochaine synchronisation réessaiera.","it":"La banca non ha condiviso i conti questa volta (Postbank consente poche letture al giorno). Gli ultimi dati restano; la prossima sincronizzazione riproverà.","pl":"Bank tym razem nie udostępnił kont (Postbank pozwala na kilka odczytów dziennie). Ostatnie dane zostają; następna synchronizacja spróbuje ponownie.","ro":"Banca nu a partajat conturile de data aceasta (Postbank permite doar câteva citiri pe zi). Ultimele date rămân; următoarea sincronizare va încerca din nou."},"error:eb_bank_rate_limited":{"en":"The bank's limit for automatic reads is used up for now. The next automatic sync tries again in 6 hours, or press “Sync everything” to read it now.","bg":"Лимитът на банката за автоматични четения е изчерпан засега. Следващата автоматична синхронизация ще опита след 6 часа, или натиснете „Синхронизирай всичко“, за да я прочетете сега.","de":"Das Limit der Bank für automatische Abrufe ist vorerst erreicht. Die nächste automatische Synchronisierung versucht es in 6 Stunden erneut, oder klicke auf „Alles synchronisieren“, um jetzt abzurufen.","es":"Se ha agotado por ahora el límite del banco para lecturas automáticas. La próxima sincronización automática lo intentará en 6 horas, o pulsa «Sincronizar todo» para leerlo ahora.","fr":"La limite de la banque pour les lectures automatiques est atteinte pour le moment. La prochaine synchronisation automatique réessaiera dans 6 heures, ou cliquez sur « Tout synchroniser » pour lire maintenant.","it":"Il limite della banca per le letture automatiche è esaurito per ora. La prossima sincronizzazione automatica riproverà tra 6 ore, oppure premi «Sincronizza tutto» per leggere subito.","pl":"Limit banku na automatyczne odczyty jest na razie wyczerpany. Następna automatyczna synchronizacja spróbuje za 6 godzin, albo kliknij „Synchronizuj wszystko”, aby odczytać teraz.","ro":"Limita băncii pentru citiri automate este epuizată deocamdată. Următoarea sincronizare automată va încerca peste 6 ore, sau apasă „Sincronizează tot” pentru a citi acum."},"error:eb_transactions_not_shared":{"en":"The bank shares the balance but not the transactions of: {param}. Reconnect the bank and switch on “Transactions” (Трансакции) for each account on its consent screen.","bg":"Банката споделя наличността, но не и транзакциите на: {param}. Свържете банката отново и включете „Трансакции“ за всяка сметка на екрана за съгласие.","de":"Die Bank teilt den Kontostand, aber nicht die Transaktionen von: {param}. Verbinden Sie die Bank neu und aktivieren Sie auf ihrer Zustimmungsseite „Transaktionen“ für jedes Konto.","es":"El banco comparte el saldo pero no las transacciones de: {param}. Vuelve a conectar el banco y activa «Transacciones» para cada cuenta en su pantalla de consentimiento.","fr":"La banque partage le solde mais pas les transactions de : {param}. Reconnectez la banque et activez « Transactions » pour chaque compte sur son écran de consentement.","it":"La banca condivide il saldo ma non le transazioni di: {param}. Ricollega la banca e attiva «Transazioni» per ogni conto nella sua schermata di consenso.","pl":"Bank udostępnia saldo, ale nie transakcje: {param}. Połącz bank ponownie i włącz „Transakcje” dla każdego konta na ekranie zgody.","ro":"Banca partajează soldul, dar nu și tranzacțiile pentru: {param}. Reconectează banca și activează „Tranzacții” pentru fiecare cont pe ecranul de consimțământ."},"error:eb_history_incomplete":{"en":"The bank didn't send the full list of transactions for: {param}. What it sent is here; the next sync reads the whole list again.","bg":"Банката не изпрати пълния списък с транзакции за: {param}. Изпратеното е тук; следващата синхронизация ще прочете целия списък отново.","de":"Die Bank hat nicht alle Transaktionen gesendet für: {param}. Was sie gesendet hat, ist hier; die nächste Synchronisierung liest die ganze Liste noch einmal.","es":"El banco no envió la lista completa de transacciones de: {param}. Lo que envió está aquí; la próxima sincronización leerá de nuevo toda la lista.","fr":"La banque n’a pas envoyé la liste complète des transactions de : {param}. Ce qu’elle a envoyé est ici ; la prochaine synchronisation relira toute la liste.","it":"La banca non ha inviato l’elenco completo delle transazioni di: {param}. Quello che ha inviato è qui; la prossima sincronizzazione rileggerà tutto l’elenco.","pl":"Bank nie przysłał pełnej listy transakcji dla: {param}. To, co przysłał, jest tutaj; następna synchronizacja odczyta całą listę ponownie.","ro":"Banca nu a trimis lista completă de tranzacții pentru: {param}. Ce a trimis este aici; următoarea sincronizare va citi din nou toată lista."},"error:eb_no_accounts":{"en":"No accounts to read: every account of this bank is hidden. Show them again here (Show), or reconnect the bank.","bg":"Няма сметки за четене: всички сметки на тази банка са скрити. Покажете ги отново тук (Покажи) или свържете банката отново.","de":"Keine Konten zum Abrufen: alle Konten dieser Bank sind ausgeblendet. Blenden Sie sie hier wieder ein (Einblenden) oder verbinden Sie die Bank neu.","es":"No hay cuentas que leer: todas las cuentas de este banco están ocultas. Muéstralas de nuevo aquí (Mostrar) o vuelve a conectar el banco.","fr":"Aucun compte à lire : tous les comptes de cette banque sont masqués. Affichez-les à nouveau ici (Afficher) ou reconnectez la banque.","it":"Nessun conto da leggere: tutti i conti di questa banca sono nascosti. Mostrali di nuovo qui (Mostra) o ricollega la banca.","pl":"Brak kont do odczytu: wszystkie konta tego banku są ukryte. Pokaż je ponownie tutaj (Pokaż) lub połącz bank ponownie.","ro":"Niciun cont de citit: toate conturile acestei bănci sunt ascunse. Afișează-le din nou aici (Afișează) sau reconectează banca."},"error:ibkr_refused":{"en":"IBKR Flex: the request was refused","bg":"IBKR Flex: заявката е отказана","de":"IBKR Flex: Die Anfrage wurde abgelehnt","es":"IBKR Flex: se rechazó la solicitud","fr":"IBKR Flex : la requête a été refusée","it":"IBKR Flex: la richiesta è stata rifiutata","pl":"IBKR Flex: żądanie zostało odrzucone","ro":"IBKR Flex: cererea a fost refuzată"},"error:ibkr_timeout":{"en":"IBKR Flex: the report wasn't ready in time, try again","bg":"IBKR Flex: отчетът не се генерира навреме, опитайте пак","de":"IBKR Flex: Der Bericht war nicht rechtzeitig fertig, versuch es noch einmal","es":"IBKR Flex: el informe no estuvo listo a tiempo, inténtalo de nuevo","fr":"IBKR Flex : le rapport n’était pas prêt à temps, réessayez","it":"IBKR Flex: il report non era pronto in tempo, riprova","pl":"IBKR Flex: raport nie był gotowy na czas, spróbuj ponownie","ro":"IBKR Flex: raportul nu a fost gata la timp, încearcă din nou"},"error:bank_access_expired":{"en":"Access to the bank has expired","bg":"Достъпът до банката е изтекъл","de":"Der Zugriff auf die Bank ist abgelaufen","es":"El acceso al banco ha caducado","fr":"L’accès à la banque a expiré","it":"L’accesso alla banca è scaduto","pl":"Dostęp do banku wygasł","ro":"Accesul la bancă a expirat"},"error:t212_rate_limited":{"en":"Trading 212: too many requests, try again in a minute","bg":"Trading 212: твърде много заявки, опитайте след минута","de":"Trading 212: zu viele Anfragen, versuch es in einer Minute erneut","es":"Trading 212: demasiadas solicitudes, inténtalo dentro de un minuto","fr":"Trading 212 : trop de requêtes, réessayez dans une minute","it":"Trading 212: troppe richieste, riprova tra un minuto","pl":"Trading 212: zbyt wiele żądań, spróbuj za minutę","ro":"Trading 212: prea multe cereri, încearcă peste un minut"},"error:invalid_session":{"en":"Invalid session","bg":"Невалидна сесия","de":"Ungültige Sitzung","es":"Sesión no válida","fr":"Session non valide","it":"Sessione non valida","pl":"Nieprawidłowa sesja","ro":"Sesiune nevalidă"},"error:bank_app_missing":{"en":"Set up your Enable Banking application first (Connections).","bg":"Първо настройте приложението си в Enable Banking (Връзки).","de":"Richte zuerst deine Enable-Banking-Anwendung ein (Verbindungen).","es":"Configura primero tu aplicación de Enable Banking (Conexiones).","fr":"Configurez d’abord votre application Enable Banking (Connexions).","it":"Configura prima la tua applicazione Enable Banking (Connessioni).","pl":"Najpierw skonfiguruj aplikację Enable Banking (Połączenia).","ro":"Configurează mai întâi aplicația Enable Banking (Conexiuni)."},"error:invalid_app_id":{"en":"That doesn’t look like an Enable Banking application ID.","bg":"Това не прилича на ID на приложение в Enable Banking.","de":"Das sieht nicht nach einer Enable-Banking-Anwendungs-ID aus.","es":"Eso no parece un ID de aplicación de Enable Banking.","fr":"Cela ne ressemble pas à un ID d’application Enable Banking.","it":"Non sembra un ID di applicazione Enable Banking.","pl":"To nie wygląda na ID aplikacji Enable Banking.","ro":"Nu pare un ID de aplicație Enable Banking."},"error:invalid_private_key":{"en":"The private key couldn’t be read. Choose the .pem file Enable Banking downloaded.","bg":"Частният ключ не можа да се прочете. Изберете .pem файла от Enable Banking.","de":"Der private Schlüssel ist nicht lesbar. Wähle die .pem-Datei von Enable Banking.","es":"No se pudo leer la clave privada. Elige el archivo .pem que descargó Enable Banking.","fr":"La clé privée est illisible. Choisissez le fichier .pem téléchargé depuis Enable Banking.","it":"Impossibile leggere la chiave privata. Scegli il file .pem scaricato da Enable Banking.","pl":"Nie udało się odczytać klucza prywatnego. Wybierz plik .pem z Enable Banking.","ro":"Cheia privată nu a putut fi citită. Alege fișierul .pem descărcat de la Enable Banking."},"error:bank_connect_failed":{"en":"The bank couldn’t be connected. Try again.","bg":"Банката не можа да се свърже. Опитайте отново.","de":"Die Bank konnte nicht verbunden werden. Versuche es erneut.","es":"No se pudo conectar el banco. Inténtalo de nuevo.","fr":"La banque n’a pas pu être connectée. Réessayez.","it":"Impossibile collegare la banca. Riprova.","pl":"Nie udało się połączyć banku. Spróbuj ponownie.","ro":"Banca nu a putut fi conectată. Încearcă din nou."},"error:bank_consent_refused":{"en":"The access wasn’t approved in the bank.","bg":"Достъпът не беше одобрен в банката.","de":"Der Zugriff wurde in der Bank nicht erlaubt.","es":"El acceso no se aprobó en el banco.","fr":"L’accès n’a pas été autorisé dans la banque.","it":"L’accesso non è stato approvato nella banca.","pl":"Dostęp nie został zatwierdzony w banku.","ro":"Accesul nu a fost aprobat în bancă."},"error:sync_running":{"en":"A sync is already running. Wait for it to finish.","bg":"Вече тече синхронизиране. Изчакайте да приключи.","de":"Es läuft schon eine Synchronisierung. Warte, bis sie fertig ist.","es":"Ya hay una sincronización en curso. Espera a que termine.","fr":"Une synchronisation est déjà en cours. Attendez qu’elle se termine.","it":"È già in corso una sincronizzazione. Attendi che finisca.","pl":"Synchronizacja już trwa. Poczekaj, aż się skończy.","ro":"O sincronizare rulează deja. Așteaptă să se termine."},"error:bank_url_invalid":{"en":"That isn't the address the bank sent you to. Copy the whole address, starting with https://127.0.0.1.","bg":"Това не е адресът, към който ви изпрати банката. Копирайте целия адрес, започващ с https://127.0.0.1.","de":"Das ist nicht die Adresse, an die dich die Bank geschickt hat. Kopiere die ganze Adresse, beginnend mit https://127.0.0.1.","es":"Esa no es la dirección a la que te envió el banco. Copia la dirección completa, que empieza por https://127.0.0.1.","fr":"Ce n’est pas l’adresse où la banque vous a envoyé. Copiez l’adresse complète, qui commence par https://127.0.0.1.","it":"Non è l’indirizzo a cui ti ha mandato la banca. Copia l’indirizzo completo, che inizia con https://127.0.0.1.","pl":"To nie jest adres, na który skierował cię bank. Skopiuj cały adres zaczynający się od https://127.0.0.1.","ro":"Nu este adresa la care te-a trimis banca. Copiază adresa completă, care începe cu https://127.0.0.1."},"error:unknown_tool":{"en":"Unknown tool","bg":"Непознат инструмент","de":"Unbekanntes Werkzeug","es":"Herramienta desconocida","fr":"Outil inconnu","it":"Strumento sconosciuto","pl":"Nieznane narzędzie","ro":"Instrument necunoscut"},"error:mcp_writes_off":{"en":"Changes from AI apps are off (Settings → Connect to AI apps).","bg":"Промените от AI приложения са изключени (Настройки → Свързване с AI приложения).","de":"Änderungen durch KI-Apps sind aus (Einstellungen → Mit KI-Apps verbinden).","es":"Los cambios de apps de IA están desactivados (Ajustes → Conectar con apps de IA).","fr":"Les modifications par les apps d’IA sont désactivées (Paramètres → Connecter des apps d’IA).","it":"Le modifiche dalle app di IA sono disattivate (Impostazioni → Collega app di IA).","pl":"Zmiany z aplikacji AI są wyłączone (Ustawienia → Połącz z aplikacjami AI).","ro":"Modificările din aplicații AI sunt oprite (Setări → Conectează aplicații AI)."},"error:restore_invalid_file":{"en":"That file isn't a KontoMate backup (.tar.gz).","bg":"Този файл не е копие на KontoMate (.tar.gz).","de":"Diese Datei ist keine KontoMate-Sicherung (.tar.gz).","es":"Ese archivo no es una copia de KontoMate (.tar.gz).","fr":"Ce fichier n’est pas une sauvegarde KontoMate (.tar.gz).","it":"Quel file non è un backup di KontoMate (.tar.gz).","pl":"Ten plik nie jest kopią KontoMate (.tar.gz).","ro":"Fișierul nu este o copie KontoMate (.tar.gz)."},"error:restore_file_missing":{"en":"The backup file is no longer there.","bg":"Файлът с копието вече го няма.","de":"Die Sicherungsdatei ist nicht mehr da.","es":"El archivo de copia ya no está.","fr":"Le fichier de sauvegarde n’est plus là.","it":"Il file di backup non c’è più.","pl":"Pliku kopii już nie ma.","ro":"Fișierul copiei nu mai există."},"error:restore_failed":{"en":"The backup couldn't be opened, so nothing changed: your data is as it was.","bg":"Копието не можа да се отвори, затова нищо не е променено: данните ви са както преди.","de":"Die Sicherung ließ sich nicht öffnen, also hat sich nichts geändert: Deine Daten sind wie vorher.","es":"No se pudo abrir la copia, así que nada cambió: tus datos siguen igual.","fr":"La sauvegarde n’a pas pu être ouverte, rien n’a changé : vos données sont comme avant.","it":"Il backup non si è potuto aprire, quindi nulla è cambiato: i dati sono come prima.","pl":"Nie udało się otworzyć kopii, więc nic się nie zmieniło: dane są jak wcześniej.","ro":"Copia nu a putut fi deschisă, deci nimic nu s-a schimbat: datele sunt ca înainte."},"error:restore_newer_version":{"en":"This backup was made by KontoMate {param}, which is newer than this one. Please update KontoMate first.","bg":"Това копие е направено от KontoMate {param}, по-нова версия от тази. Първо обновете KontoMate.","de":"Diese Sicherung stammt von KontoMate {param}, einer neueren Version als dieser. Aktualisiere zuerst KontoMate.","es":"Esta copia es de KontoMate {param}, una versión más nueva que esta. Actualiza KontoMate primero.","fr":"Cette sauvegarde vient de KontoMate {param}, une version plus récente que celle-ci. Mettez d’abord KontoMate à jour.","it":"Questo backup è di KontoMate {param}, più nuovo di questo. Aggiorna prima KontoMate.","pl":"Ta kopia pochodzi z KontoMate {param}, nowszej wersji niż ta. Najpierw zaktualizuj KontoMate.","ro":"Această copie este făcută de KontoMate {param}, o versiune mai nouă decât aceasta. Actualizează mai întâi KontoMate."},"error:restore_too_big":{"en":"That file is too big for a KontoMate backup.","bg":"Този файл е твърде голям за копие на KontoMate.","de":"Diese Datei ist zu groß für eine KontoMate-Sicherung.","es":"Ese archivo es demasiado grande para ser una copia de KontoMate.","fr":"Ce fichier est trop gros pour une sauvegarde KontoMate.","it":"Quel file è troppo grande per un backup di KontoMate.","pl":"Ten plik jest za duży jak na kopię KontoMate.","ro":"Fișierul este prea mare pentru o copie KontoMate."},"error:restore_no_space":{"en":"There isn't enough free space on the disk for this backup.","bg":"На диска няма достатъчно свободно място за това копие.","de":"Auf dem Datenträger ist nicht genug Platz für diese Sicherung.","es":"No hay espacio libre suficiente en el disco para esta copia.","fr":"Il n’y a pas assez d’espace libre sur le disque pour cette sauvegarde.","it":"Sul disco non c’è abbastanza spazio libero per questo backup.","pl":"Na dysku jest za mało wolnego miejsca na tę kopię.","ro":"Pe disc nu este destul spațiu liber pentru această copie."},"error:move_same":{"en":"That's where your data already is.","bg":"Данните ви вече са там.","de":"Dort liegen deine Daten schon.","es":"Tus datos ya están ahí.","fr":"Vos données sont déjà là.","it":"I tuoi dati sono già lì.","pl":"Twoje dane już tam są.","ro":"Datele tale sunt deja acolo."},"error:move_inside":{"en":"Choose a folder outside the current data folder.","bg":"Изберете папка извън сегашната папка с данни.","de":"Wähle einen Ordner außerhalb des jetzigen Datenordners.","es":"Elige una carpeta fuera de la carpeta de datos actual.","fr":"Choisissez un dossier hors du dossier de données actuel.","it":"Scegli una cartella fuori dalla cartella dati attuale.","pl":"Wybierz folder poza obecnym folderem danych.","ro":"Alege un folder în afara folderului de date actual."},"error:move_not_empty":{"en":"There's already a KontoMate folder with files there. Choose another place.","bg":"Там вече има папка KontoMate с файлове. Изберете друго място.","de":"Dort gibt es schon einen KontoMate-Ordner mit Dateien. Wähle einen anderen Ort.","es":"Ya hay una carpeta KontoMate con archivos ahí. Elige otro sitio.","fr":"Il y a déjà un dossier KontoMate avec des fichiers. Choisissez un autre emplacement.","it":"C’è già una cartella KontoMate con dei file. Scegli un altro posto.","pl":"Jest tam już folder KontoMate z plikami. Wybierz inne miejsce.","ro":"Există deja acolo un folder KontoMate cu fișiere. Alege alt loc."},"error:move_copy_failed":{"en":"The data couldn't be copied to the new folder (full disk or no permission?), so it stayed where it was.","bg":"Данните не можаха да се копират в новата папка (пълен диск или няма права?), затова останаха на мястото си.","de":"Die Daten ließen sich nicht in den neuen Ordner kopieren (Datenträger voll oder keine Berechtigung?), sie blieben also, wo sie waren.","es":"No se pudieron copiar los datos a la carpeta nueva (¿disco lleno o sin permiso?), así que se quedaron donde estaban.","fr":"Les données n’ont pas pu être copiées dans le nouveau dossier (disque plein ou pas d’autorisation ?), elles sont restées en place.","it":"Non è stato possibile copiare i dati nella nuova cartella (disco pieno o permessi mancanti?), quindi sono rimasti dov’erano.","pl":"Nie udało się skopiować danych do nowego folderu (pełny dysk lub brak uprawnień?), więc zostały na miejscu.","ro":"Datele nu au putut fi copiate în noul folder (disc plin sau fără permisiune?), așa că au rămas pe loc."},"error:move_expired":{"en":"The folder you chose is no longer waiting. Choose it again with Move…","bg":"Избраната папка вече не чака. Изберете я отново с Премести…","de":"Der gewählte Ordner wartet nicht mehr. Wähle ihn mit Verschieben… erneut.","es":"La carpeta elegida ya no está en espera. Elígela de nuevo con Mover…","fr":"Le dossier choisi n’est plus en attente. Choisissez-le à nouveau avec Déplacer…","it":"La cartella scelta non è più in attesa. Sceglila di nuovo con Sposta…","pl":"Wybrany folder już nie czeka. Wybierz go ponownie przez Przenieś…","ro":"Dosarul ales nu mai așteaptă. Alege-l din nou cu Mută…"},"seed:Злато (грам)":{"en":"Gold (gram)","bg":"Злато (грам)","de":"Gold (Gramm)","es":"Oro (gramo)","fr":"Or (gramme)","it":"Oro (grammo)","pl":"Złoto (gram)","ro":"Aur (gram)"},"seed:Сребро (грам)":{"en":"Silver (gram)","bg":"Сребро (грам)","de":"Silber (Gramm)","es":"Plata (gramo)","fr":"Argent (gramme)","it":"Argento (grammo)","pl":"Srebro (gram)","ro":"Argint (gram)"},"error:not_found":{"en":"The entry wasn't found","bg":"Записът не е намерен","de":"Der Eintrag wurde nicht gefunden","es":"No se encontró la entrada","fr":"L’entrée est introuvable","it":"Voce non trovata","pl":"Nie znaleziono wpisu","ro":"Înregistrarea nu a fost găsită"},"error:invalid_amount":{"en":"Enter a valid amount (at most 1 trillion).","bg":"Въведете валидна сума (най-много 1 трилион).","de":"Gib einen gültigen Betrag ein (höchstens 1 Billion).","es":"Introduce un importe válido (como máximo un billón).","fr":"Saisissez un montant valide (au plus 1 000 milliards).","it":"Inserisci un importo valido (al massimo mille miliardi).","pl":"Podaj prawidłową kwotę (najwyżej 1 bilion).","ro":"Introdu o sumă validă (cel mult 1.000 de miliarde)."},"error:negative_amount":{"en":"The amount can't be negative.","bg":"Сумата не може да е отрицателна.","de":"Der Betrag darf nicht negativ sein.","es":"El importe no puede ser negativo.","fr":"Le montant ne peut pas être négatif.","it":"L'importo non può essere negativo.","pl":"Kwota nie może być ujemna.","ro":"Suma nu poate fi negativă."},"error:invalid_quantity":{"en":"Enter a quantity greater than zero (at most 1 trillion).","bg":"Въведете количество над нула (най-много 1 трилион).","de":"Gib eine Menge über null ein (höchstens 1 Billion).","es":"Introduce una cantidad mayor que cero (como máximo un billón).","fr":"Saisissez une quantité supérieure à zéro (au plus 1 000 milliards).","it":"Inserisci una quantità maggiore di zero (al massimo mille miliardi).","pl":"Podaj ilość większą od zera (najwyżej 1 bilion).","ro":"Introdu o cantitate mai mare decât zero (cel mult 1.000 de miliarde)."},"error:invalid_percent":{"en":"Enter a percentage greater than 0 and at most {param}.","bg":"Въведете процент над 0 и най-много {param}.","de":"Gib einen Prozentsatz über 0 und höchstens {param} ein.","es":"Introduce un porcentaje mayor que 0 y como máximo {param}.","fr":"Saisissez un pourcentage supérieur à 0 et au plus égal à {param}.","it":"Inserisci una percentuale maggiore di 0 e al massimo {param}.","pl":"Podaj procent większy od 0 i najwyżej {param}.","ro":"Introdu un procent mai mare decât 0 și cel mult {param}."},"error:invalid_day":{"en":"Enter a day between 1 and 31.","bg":"Въведете ден между 1 и 31.","de":"Gib einen Tag zwischen 1 und 31 ein.","es":"Introduce un día entre 1 y 31.","fr":"Saisissez un jour entre 1 et 31.","it":"Inserisci un giorno tra 1 e 31.","pl":"Podaj dzień od 1 do 31.","ro":"Introdu o zi între 1 și 31."},"error:invalid_odometer":{"en":"Enter the odometer in whole km, below 10 million.","bg":"Въведете километража в цели км, под 10 милиона.","de":"Gib den Kilometerstand in ganzen km ein, unter 10 Millionen.","es":"Introduce el kilometraje en km enteros, menos de 10 millones.","fr":"Saisissez le kilométrage en km entiers, moins de 10 millions.","it":"Inserisci il chilometraggio in km interi, meno di 10 milioni.","pl":"Podaj przebieg w pełnych km, poniżej 10 milionów.","ro":"Introdu kilometrajul în km întregi, sub 10 milioane."},"error:row_invalid":{"en":"Row {param} can't be saved.","bg":"Ред {param} не може да бъде запазен.","de":"Zeile {param} kann nicht gespeichert werden.","es":"La fila {param} no se puede guardar.","fr":"La ligne {param} ne peut pas être enregistrée.","it":"La riga {param} non può essere salvata.","pl":"Nie można zapisać wiersza {param}.","ro":"Rândul {param} nu poate fi salvat."},"error:asset_not_found":{"en":"The asset wasn't found","bg":"Активът не е намерен","de":"Die Anlage wurde nicht gefunden","es":"No se encontró el activo","fr":"L’actif est introuvable","it":"Asset non trovato","pl":"Nie znaleziono aktywa","ro":"Activul nu a fost găsit"},"error:asset_shared":{"en":"This is a shared market asset, so it can't be changed. Add your own asset instead.","bg":"Това е общ пазарен актив и не може да се променя. Добавете свой актив.","de":"Das ist eine gemeinsame Marktanlage und kann nicht geändert werden. Fügen Sie stattdessen eine eigene Anlage hinzu.","es":"Es un activo de mercado compartido y no se puede cambiar. Añade tu propio activo.","fr":"C’est un actif de marché partagé : il ne peut pas être modifié. Ajoutez plutôt votre propre actif.","it":"È un asset di mercato condiviso e non si può modificare. Aggiungi invece un tuo asset.","pl":"To wspólne aktywo rynkowe i nie można go zmienić. Dodaj zamiast tego własne aktywo.","ro":"Este un activ de piață comun și nu poate fi modificat. Adaugă în schimb propriul activ."},"error:no_user":{"en":"Your session isn't linked to a KontoMate account. Sign in again.","bg":"Сесията ви не е свързана с акаунт в KontoMate. Влезте отново.","de":"Ihre Sitzung ist mit keinem KontoMate-Konto verbunden. Melden Sie sich erneut an.","es":"Tu sesión no está vinculada a ninguna cuenta de KontoMate. Vuelve a iniciar sesión.","fr":"Votre session n’est liée à aucun compte KontoMate. Reconnectez-vous.","it":"La sessione non è collegata a un account KontoMate. Accedi di nuovo.","pl":"Twoja sesja nie jest powiązana z kontem KontoMate. Zaloguj się ponownie.","ro":"Sesiunea ta nu este legată de un cont KontoMate. Conectează-te din nou."},"error:db_role_not_isolated":{"en":"The server's database connection is set up wrongly. Contact support.","bg":"Връзката на сървъра с базата данни е настроена грешно. Свържете се с поддръжката.","de":"Die Datenbankverbindung des Servers ist falsch eingerichtet. Wenden Sie sich an den Support.","es":"La conexión del servidor con la base de datos está mal configurada. Contacta con el soporte.","fr":"La connexion du serveur à la base de données est mal configurée. Contactez le support.","it":"La connessione del server al database è configurata in modo errato. Contatta l’assistenza.","pl":"Połączenie serwera z bazą danych jest źle skonfigurowane. Skontaktuj się z pomocą techniczną.","ro":"Conexiunea serverului la baza de date este configurată greșit. Contactează asistența."},"error:field_too_long":{"en":"Field too long: {param}","bg":"Твърде дълго поле: {param}","de":"Feld zu lang: {param}","es":"Campo demasiado largo: {param}","fr":"Champ trop long : {param}","it":"Campo troppo lungo: {param}","pl":"Zbyt długie pole: {param}","ro":"Câmp prea lung: {param}"},"error:account_not_found":{"en":"The account wasn't found","bg":"Сметката не е намерена","de":"Das Konto wurde nicht gefunden","es":"No se encontró la cuenta","fr":"Le compte est introuvable","it":"Conto non trovato","pl":"Nie znaleziono konta","ro":"Contul nu a fost găsit"},"error:no_rows":{"en":"No rows to import","bg":"Няма редове за импорт","de":"Keine Zeilen zum Importieren","es":"No hay filas para importar","fr":"Aucune ligne à importer","it":"Nessuna riga da importare","pl":"Brak wierszy do importu","ro":"Niciun rând de importat"},"error:exchange_rate_limited":{"en":"The platform says there were too many requests. Try again in a few minutes.","bg":"Платформата съобщава за твърде много заявки. Опитайте отново след няколко минути.","de":"Die Plattform meldet zu viele Anfragen. In einigen Minuten erneut versuchen.","es":"La plataforma indica demasiadas solicitudes. Inténtalo en unos minutos.","fr":"La plateforme signale trop de requêtes. Réessayez dans quelques minutes.","it":"La piattaforma segnala troppe richieste. Riprova tra qualche minuto.","pl":"Platforma zgłasza zbyt wiele żądań. Spróbuj ponownie za kilka minut.","ro":"Platforma raportează prea multe cereri. Încearcă din nou peste câteva minute."},"error:choose_category":{"en":"Choose a category first","bg":"Първо изберете категория","de":"Wählen Sie zuerst eine Kategorie","es":"Elige primero una categoría","fr":"Choisissez d’abord une catégorie","it":"Scegli prima una categoria","pl":"Najpierw wybierz kategorię","ro":"Alege mai întâi o categorie"},"error:category_archived":{"en":"This category is archived. Turn it on again under Budget → Manage.","bg":"Тази категория е архивирана. Включете я отново от Бюджет → Управление.","de":"Diese Kategorie ist archiviert. Unter Budget → Verwalten wieder einschalten.","es":"Esta categoría está archivada. Reactívala en Presupuesto → Gestionar.","fr":"Cette catégorie est archivée. Réactivez-la dans Budget → Gérer.","it":"Questa categoria è archiviata. Riattivala da Budget → Gestisci.","pl":"Ta kategoria jest zarchiwizowana. Włącz ją w Budżet → Zarządzaj.","ro":"Categoria este arhivată. Reactiveaz-o din Buget → Gestionează."},"error:invalid_property_cost_kind":{"en":"Unknown property cost kind","bg":"Непознат вид разход за имот","de":"Unbekannte Kostenart für die Immobilie","es":"Tipo de gasto del inmueble desconocido","fr":"Type de dépense inconnu","it":"Tipo di spesa sconosciuto","pl":"Nieznany rodzaj kosztu","ro":"Tip de cheltuială necunoscut"},"error:invalid_property_usage":{"en":"Unknown property use","bg":"Непознато предназначение на имота","de":"Unbekannte Nutzung","es":"Uso del inmueble desconocido","fr":"Usage inconnu","it":"Uso sconosciuto","pl":"Nieznane przeznaczenie","ro":"Utilizare necunoscută"},"error:invalid_car_cost_kind":{"en":"Unknown car cost kind","bg":"Непознат вид разход за автомобил","de":"Unbekannte Kostenart fürs Auto","es":"Tipo de gasto del coche desconocido","fr":"Type de dépense inconnu","it":"Tipo di spesa sconosciuto","pl":"Nieznany rodzaj kosztu","ro":"Tip de cheltuială necunoscut"},"error:invalid_date":{"en":"Invalid date","bg":"Невалидна дата","de":"Ungültiges Datum","es":"Fecha no válida","fr":"Date invalide","it":"Data non valida","pl":"Nieprawidłowa data","ro":"Dată invalidă"},"error:file_already_imported":{"en":"Already imported: {param}","bg":"Вече е импортиран: {param}","de":"Bereits importiert: {param}","es":"Ya importado: {param}","fr":"Déjà importé : {param}","it":"Già importato: {param}","pl":"Już zaimportowany: {param}","ro":"Deja importat: {param}"},"error:invalid_file_hash":{"en":"Invalid file fingerprint","bg":"Невалиден отпечатък на файла","de":"Ungültiger Datei-Fingerabdruck","es":"Huella del archivo no válida","fr":"Empreinte de fichier invalide","it":"Impronta del file non valida","pl":"Nieprawidłowy odcisk pliku","ro":"Amprentă de fișier invalidă"},"error:amount_or_quantity":{"en":"Enter an amount or a quantity","bg":"Въведете сума или количество","de":"Geben Sie einen Betrag oder eine Menge ein","es":"Introduce un importe o una cantidad","fr":"Saisissez un montant ou une quantité","it":"Inserisci un importo o una quantità","pl":"Podaj kwotę lub ilość","ro":"Introdu o sumă sau o cantitate"},"error:quantity_needs_asset":{"en":"A fixed quantity needs an asset","bg":"Фиксираното количество изисква актив","de":"Eine feste Menge braucht eine Anlage","es":"Una cantidad fija necesita un activo","fr":"Une quantité fixe nécessite un actif","it":"Una quantità fissa richiede un asset","pl":"Stała ilość wymaga aktywa","ro":"O cantitate fixă necesită un activ"},"error:positive_number":{"en":"The value must be greater than zero","bg":"Стойността трябва да е по-голяма от нула","de":"Der Wert muss größer als null sein","es":"El valor debe ser mayor que cero","fr":"La valeur doit être supérieure à zéro","it":"Il valore deve essere maggiore di zero","pl":"Wartość musi być większa od zera","ro":"Valoarea trebuie să fie mai mare decât zero"},"error:amount_unknown":{"en":"Enter the amount paid: there is no price for this asset yet","bg":"Въведете платената сума: още няма цена за този актив","de":"Geben Sie den bezahlten Betrag ein: für diese Anlage gibt es noch keinen Preis","es":"Introduce el importe pagado: aún no hay precio para este activo","fr":"Saisissez le montant payé : cet actif n’a pas encore de prix","it":"Inserisci l’importo pagato: questo asset non ha ancora un prezzo","pl":"Podaj zapłaconą kwotę: brak jeszcze ceny tego aktywa","ro":"Introdu suma plătită: activul nu are încă un preț"},"error:purchase_row_invalid":{"en":"Row {param}: check the date, symbol, quantity and total","bg":"Ред {param}: проверете датата, символа, количеството и сумата","de":"Zeile {param}: Datum, Symbol, Menge und Betrag prüfen","es":"Fila {param}: revisa la fecha, el símbolo, la cantidad y el total","fr":"Ligne {param} : vérifiez la date, le symbole, la quantité et le total","it":"Riga {param}: controlla data, simbolo, quantità e totale","pl":"Wiersz {param}: sprawdź datę, symbol, ilość i kwotę","ro":"Rândul {param}: verifică data, simbolul, cantitatea și totalul"},"error:manual_account_missing":{"en":"The manual assets account is missing","bg":"Липсва ръчната сметка за активи","de":"Das manuelle Anlagekonto fehlt","es":"Falta la cuenta manual de activos","fr":"Le compte d’actifs manuel est manquant","it":"Manca il conto manuale degli asset","pl":"Brak ręcznego konta aktywów","ro":"Lipsește contul manual de active"},"error:unknown_method":{"en":"Unknown method: {param}","bg":"Непознат метод: {param}","de":"Unbekannte Methode: {param}","es":"Método desconocido: {param}","fr":"Méthode inconnue : {param}","it":"Metodo sconosciuto: {param}","pl":"Nieznana metoda: {param}","ro":"Metodă necunoscută: {param}"},"error:invalid_method":{"en":"Invalid method","bg":"Невалиден метод","de":"Ungültige Methode","es":"Método no válido","fr":"Méthode non valide","it":"Metodo non valido","pl":"Nieprawidłowa metoda","ro":"Metodă nevalidă"},"error:missing_field":{"en":"Missing field: {param}","bg":"Липсва поле: {param}","de":"Fehlendes Feld: {param}","es":"Falta un campo: {param}","fr":"Champ manquant : {param}","it":"Campo mancante: {param}","pl":"Brakuje pola: {param}","ro":"Lipsește câmpul: {param}"},"error:pattern_too_short":{"en":"The pattern must be at least 3 characters","bg":"Шаблонът трябва да е поне 3 символа","de":"Das Muster muss mindestens 3 Zeichen haben","es":"El patrón debe tener al menos 3 caracteres","fr":"Le motif doit comporter au moins 3 caractères","it":"Il modello deve avere almeno 3 caratteri","pl":"Wzorzec musi mieć co najmniej 3 znaki","ro":"Modelul trebuie să aibă cel puțin 3 caractere"},"error:goal_not_found":{"en":"The goal wasn't found","bg":"Целта не е намерена","de":"Das Ziel wurde nicht gefunden","es":"No se encontró el objetivo","fr":"L’objectif est introuvable","it":"Obiettivo non trovato","pl":"Nie znaleziono celu","ro":"Obiectivul nu a fost găsit"},"error:transaction_not_found":{"en":"The transaction wasn't found","bg":"Транзакцията не е намерена","de":"Der Umsatz wurde nicht gefunden","es":"No se encontró el movimiento","fr":"L’opération est introuvable","it":"Movimento non trovato","pl":"Nie znaleziono transakcji","ro":"Tranzacția nu a fost găsită"},"error:manual_accounts_only":{"en":"Only manual accounts can be edited","bg":"Само ръчни сметки могат да се редактират","de":"Nur manuelle Konten können bearbeitet werden","es":"Solo se pueden editar cuentas manuales","fr":"Seuls les comptes manuels peuvent être modifiés","it":"Si possono modificare solo i conti manuali","pl":"Można edytować tylko konta ręczne","ro":"Doar conturile manuale pot fi editate"},"error:manual_tx_manual_accounts":{"en":"You can only type transactions into cash, or into an account you added or imported yourself. A connected account gets them from the bank.","bg":"На ръка можете да добавяте транзакции само към парите в брой и към сметки, които сте добавили или импортирали. Свързаната сметка ги получава от банката.","de":"Von Hand kannst du Umsätze nur beim Bargeld eintragen oder in Konten, die du selbst angelegt oder importiert hast. Ein verbundenes Konto bekommt sie von der Bank.","es":"Solo puedes añadir movimientos a mano en el efectivo o en una cuenta que hayas añadido o importado tú. Una cuenta conectada los recibe del banco.","fr":"Vous ne pouvez saisir des opérations que dans les espèces ou dans un compte que vous avez ajouté ou importé. Un compte connecté les reçoit de la banque.","it":"Puoi inserire movimenti a mano solo nei contanti o in un conto che hai aggiunto o importato tu. Un conto collegato li riceve dalla banca.","pl":"Ręcznie można dodawać transakcje tylko do gotówki oraz do kont dodanych lub zaimportowanych przez Ciebie. Połączone konto dostaje je z banku.","ro":"Poți adăuga manual tranzacții doar la numerar sau într-un cont adăugat ori importat de tine. Un cont conectat le primește de la bancă."},"error:confirm_delete":{"en":"Confirm with the confirmation word","bg":"Потвърдете с думата ИЗТРИЙ","de":"Bestätige mit dem Bestätigungswort","es":"Confirma con la palabra de confirmación","fr":"Confirmez avec le mot de confirmation","it":"Conferma con la parola di conferma","pl":"Potwierdź słowem potwierdzającym","ro":"Confirmă cu cuvântul de confirmare"},"error:report_not_found":{"en":"The report wasn't found","bg":"Отчетът не е намерен","de":"Der Bericht wurde nicht gefunden","es":"No se encontró el informe","fr":"Le rapport est introuvable","it":"Report non trovato","pl":"Nie znaleziono raportu","ro":"Raportul nu a fost găsit"},"error:unknown_setting":{"en":"Unknown setting","bg":"Непозната настройка","de":"Unbekannte Einstellung","es":"Ajuste desconocido","fr":"Paramètre inconnu","it":"Impostazione sconosciuta","pl":"Nieznane ustawienie","ro":"Setare necunoscută"},"error:invalid_setting":{"en":"This value isn't allowed for {param}","bg":"Тази стойност не е позволена за {param}","de":"Dieser Wert ist für {param} nicht erlaubt","es":"Este valor no está permitido para {param}","fr":"Cette valeur n’est pas autorisée pour {param}","it":"Questo valore non è consentito per {param}","pl":"Ta wartość jest niedozwolona dla {param}","ro":"Această valoare nu este permisă pentru {param}"},"error:own_names":{"en":"Write your first and last name the way your bank shows them (up to 5 spellings)","bg":"Напишете името и фамилията си така, както ги показва банката (до 5 варианта)","de":"Gib deinen Vor- und Nachnamen so an, wie deine Bank sie zeigt (bis zu 5 Schreibweisen)","es":"Escribe tu nombre y apellido como los muestra tu banco (hasta 5 variantes)","fr":"Indiquez votre prénom et votre nom tels que votre banque les affiche (5 variantes au plus)","it":"Scrivi nome e cognome come li mostra la tua banca (fino a 5 varianti)","pl":"Podaj imię i nazwisko tak, jak pokazuje je bank (do 5 wariantów)","ro":"Scrie prenumele și numele așa cum le afișează banca (cel mult 5 variante)"},"error:invalid_cooldown":{"en":"The time between two alerts must be 1 to 720 hours","bg":"Времето между две аларми трябва да е от 1 до 720 часа","de":"Die Zeit zwischen zwei Alarmen muss 1 bis 720 Stunden betragen","es":"El tiempo entre dos alertas debe ser de 1 a 720 horas","fr":"Le délai entre deux alertes doit être de 1 à 720 heures","it":"Il tempo tra due avvisi deve essere da 1 a 720 ore","pl":"Czas między dwoma alertami musi wynosić od 1 do 720 godzin","ro":"Timpul dintre două alerte trebuie să fie între 1 și 720 de ore"},"error:invalid_input":{"en":"Some of the entered values aren't valid. Check them and try again.","bg":"Някои от въведените стойности не са валидни. Проверете ги и опитайте отново.","de":"Einige eingegebene Werte sind ungültig. Prüfe sie und versuche es erneut.","es":"Algunos de los valores introducidos no son válidos. Revísalos e inténtalo de nuevo.","fr":"Certaines valeurs saisies ne sont pas valides. Vérifiez-les et réessayez.","it":"Alcuni dei valori inseriti non sono validi. Controllali e riprova.","pl":"Niektóre wprowadzone wartości są nieprawidłowe. Sprawdź je i spróbuj ponownie.","ro":"Unele dintre valorile introduse nu sunt valide. Verifică-le și încearcă din nou."},"error:quota_reached":{"en":"You've reached the limit for this for now. Try again later: limits reset every hour or day.","bg":"Достигнахте лимита за това засега. Опитайте по-късно – лимитите се нулират всеки час или ден.","de":"Du hast das Limit dafür vorerst erreicht. Versuche es später erneut: Die Limits werden stündlich oder täglich zurückgesetzt.","es":"Has alcanzado el límite por ahora. Inténtalo más tarde: los límites se reinician cada hora o cada día.","fr":"Vous avez atteint la limite pour le moment. Réessayez plus tard : les limites sont remises à zéro chaque heure ou chaque jour.","it":"Hai raggiunto il limite per ora. Riprova più tardi: i limiti si azzerano ogni ora o ogni giorno.","pl":"Osiągnięto na razie limit. Spróbuj później: limity resetują się co godzinę lub co dzień.","ro":"Ai atins limita deocamdată. Încearcă mai târziu: limitele se resetează în fiecare oră sau zi."},"error:demo_loaded":{"en":"The demo data is already loaded.","bg":"Демо данните вече са заредени.","de":"Die Demodaten sind bereits geladen.","es":"Los datos de demostración ya están cargados.","fr":"Les données de démo sont déjà chargées.","it":"I dati demo sono già caricati.","pl":"Dane demo są już wczytane.","ro":"Datele demo sunt deja încărcate."},"error:demo_not_empty":{"en":"Demo data can only be added to an empty account.","bg":"Демо данни може да се добавят само в празен акаунт.","de":"Demodaten lassen sich nur in ein leeres Konto laden.","es":"Los datos de demostración solo se pueden añadir a una cuenta vacía.","fr":"Les données de démo ne peuvent être ajoutées qu'à un compte vide.","it":"I dati demo si possono aggiungere solo a un account vuoto.","pl":"Dane demo można dodać tylko do pustego konta.","ro":"Datele demo pot fi adăugate doar într-un cont gol."},"error:demo_not_loaded":{"en":"There is no demo data to remove.","bg":"Няма демо данни за премахване.","de":"Es gibt keine Demodaten zum Entfernen.","es":"No hay datos de demostración que eliminar.","fr":"Il n'y a pas de données de démo à supprimer.","it":"Non ci sono dati demo da rimuovere.","pl":"Nie ma danych demo do usunięcia.","ro":"Nu există date demo de șters."},"error:invalid_year":{"en":"Enter a valid year between 1900 and next year.","bg":"Въведете валидна година между 1900 и следващата година.","de":"Gib ein gültiges Jahr zwischen 1900 und dem nächsten Jahr ein.","es":"Introduce un año válido entre 1900 y el año que viene.","fr":"Saisissez une année valide entre 1900 et l'année prochaine.","it":"Inserisci un anno valido tra il 1900 e l'anno prossimo.","pl":"Podaj prawidłowy rok od 1900 do przyszłego roku.","ro":"Introdu un an valid între 1900 și anul viitor."},"error:too_many_rules":{"en":"You have the maximum of 300 category rules. Delete some you don't need first.","bg":"Имате максималните 300 правила за категории. Първо изтрийте някои, които не ви трябват.","de":"Du hast das Maximum von 300 Kategorieregeln. Lösche zuerst einige, die du nicht brauchst.","es":"Tienes el máximo de 300 reglas de categoría. Borra primero algunas que no necesites.","fr":"Vous avez le maximum de 300 règles de catégorie. Supprimez d’abord celles dont vous n’avez pas besoin.","it":"Hai il massimo di 300 regole di categoria. Elimina prima quelle che non ti servono.","pl":"Masz maksymalnie 300 reguł kategorii. Najpierw usuń te, których nie potrzebujesz.","ro":"Ai numărul maxim de 300 de reguli de categorii. Șterge mai întâi câteva de care nu ai nevoie."},"error:too_many_pending":{"en":"There are already 20 changes waiting for your OK in the assistant. Confirm or dismiss some first.","bg":"В асистента вече има 20 промени, които чакат потвърждение. Първо потвърдете или откажете някои.","de":"Im Assistenten warten schon 20 Änderungen auf dein OK. Bestätige oder verwirf zuerst einige.","es":"Ya hay 20 cambios esperando tu confirmación en el asistente. Confirma o descarta algunos primero.","fr":"20 modifications attendent déjà votre accord dans l’assistant. Confirmez-en ou ignorez-en d’abord quelques-unes.","it":"Nell’assistente ci sono già 20 modifiche in attesa di conferma. Confermane o ignorane prima alcune.","pl":"W asystencie już 20 zmian czeka na potwierdzenie. Najpierw potwierdź lub odrzuć kilka.","ro":"În asistent așteaptă deja 20 de modificări confirmarea ta. Confirmă sau renunță mai întâi la câteva."},"error:too_many_facts":{"en":"The assistant already remembers 50 facts. Delete some under Settings first.","bg":"Асистентът вече помни 50 факта. Първо изтрийте някои в Настройки.","de":"Der Assistent merkt sich schon 50 Fakten. Lösche zuerst einige in den Einstellungen.","es":"El asistente ya recuerda 50 datos. Borra algunos en Ajustes primero.","fr":"L’assistant retient déjà 50 faits. Supprimez-en d’abord quelques-uns dans les Paramètres.","it":"L’assistente ricorda già 50 fatti. Eliminane prima alcuni nelle Impostazioni.","pl":"Asystent pamięta już 50 faktów. Najpierw usuń kilka w Ustawieniach.","ro":"Asistentul reține deja 50 de fapte. Șterge mai întâi câteva în Setări."},"error:invalid_price_id":{"en":"This price ID doesn't look right. Use the ID from the price source (for CoinGecko, e.g. bitcoin).","bg":"Този ценови идентификатор не изглежда правилен. Използвайте идентификатора от източника на цени (за CoinGecko, напр. bitcoin).","de":"Diese Preis-ID sieht nicht richtig aus. Verwende die ID der Preisquelle (bei CoinGecko z. B. bitcoin).","es":"Este ID de precio no parece correcto. Usa el ID de la fuente de precios (en CoinGecko, p. ej. bitcoin).","fr":"Cet identifiant de prix ne semble pas correct. Utilisez l’identifiant de la source de prix (pour CoinGecko, p. ex. bitcoin).","it":"Questo ID prezzo non sembra corretto. Usa l’ID della fonte dei prezzi (per CoinGecko, ad es. bitcoin).","pl":"Ten identyfikator ceny wygląda na niepoprawny. Użyj identyfikatora ze źródła cen (w CoinGecko np. bitcoin).","ro":"Acest ID de preț nu pare corect. Folosește ID-ul din sursa de prețuri (pentru CoinGecko, de ex. bitcoin)."},"error:invalid_number":{"en":"Invalid number: {param}","bg":"Невалидно число: {param}","de":"Ungültige Zahl: {param}","es":"Número no válido: {param}","fr":"Nombre non valide : {param}","it":"Numero non valido: {param}","pl":"Nieprawidłowa liczba: {param}","ro":"Număr nevalid: {param}"},"error:invalid_frequency":{"en":"Invalid frequency","bg":"Невалидна честота","de":"Ungültige Häufigkeit","es":"Frecuencia no válida","fr":"Fréquence non valide","it":"Frequenza non valida","pl":"Nieprawidłowa częstotliwość","ro":"Frecvență nevalidă"},"error:invalid_currency":{"en":"Invalid currency: {param}","bg":"Невалидна валута: {param}","de":"Ungültige Währung: {param}","es":"Divisa no válida: {param}","fr":"Devise non valide : {param}","it":"Valuta non valida: {param}","pl":"Nieprawidłowa waluta: {param}","ro":"Monedă nevalidă: {param}"},"error:use_euro":{"en":"Bulgaria uses the euro now. Enter the amount in euros: 1 euro is 1.95583 leva.","bg":"България вече е с евро. Въведете сумата в евро: 1 евро е 1,95583 лева.","de":"Bulgarien hat jetzt den Euro. Gib den Betrag in Euro ein: 1 Euro sind 1,95583 Lew.","es":"Bulgaria ya usa el euro. Introduce el importe en euros: 1 euro son 1,95583 levas.","fr":"La Bulgarie est passée à l’euro. Saisissez le montant en euros : 1 euro vaut 1,95583 lev.","it":"La Bulgaria ora usa l’euro. Inserisci l’importo in euro: 1 euro vale 1,95583 lev.","pl":"W Bułgarii obowiązuje już euro. Podaj kwotę w euro: 1 euro to 1,95583 lewa.","ro":"Bulgaria folosește acum euro. Introdu suma în euro: 1 euro înseamnă 1,95583 leva."},"error:invalid_status":{"en":"Invalid status","bg":"Невалиден статус","de":"Ungültiger Status","es":"Estado no válido","fr":"Statut non valide","it":"Stato non valido","pl":"Nieprawidłowy status","ro":"Stare nevalidă"},"error:invalid_metric":{"en":"Invalid measure","bg":"Невалиден показател","de":"Ungültige Kennzahl","es":"Indicador no válido","fr":"Indicateur non valide","it":"Indicatore non valido","pl":"Nieprawidłowy wskaźnik","ro":"Indicator nevalid"},"error:invalid_month":{"en":"Invalid month (YYYY-MM)","bg":"Невалиден месец (YYYY-MM)","de":"Ungültiger Monat (JJJJ-MM)","es":"Mes no válido (AAAA-MM)","fr":"Mois non valide (AAAA-MM)","it":"Mese non valido (AAAA-MM)","pl":"Nieprawidłowy miesiąc (RRRR-MM)","ro":"Lună nevalidă (AAAA-LL)"},"error:invalid_asset_class":{"en":"Invalid asset class","bg":"Невалиден клас актив","de":"Ungültige Anlageklasse","es":"Clase de activo no válida","fr":"Classe d’actif non valide","it":"Classe di asset non valida","pl":"Nieprawidłowa klasa aktywa","ro":"Clasă de activ nevalidă"},"error:invalid_email":{"en":"Invalid email","bg":"Невалиден имейл","de":"Ungültige E-Mail","es":"Correo no válido","fr":"E-mail non valide","it":"E-mail non valida","pl":"Nieprawidłowy e-mail","ro":"E-mail nevalid"},"error:invalid_price_source":{"en":"Invalid price source","bg":"Невалиден източник на цена","de":"Ungültige Kursquelle","es":"Fuente de precio no válida","fr":"Source de cours non valide","it":"Fonte del prezzo non valida","pl":"Nieprawidłowe źródło ceny","ro":"Sursă de preț nevalidă"},"error:invalid_category_kind":{"en":"Invalid category type","bg":"Невалиден вид категория","de":"Ungültige Kategorieart","es":"Tipo de categoría no válido","fr":"Type de catégorie non valide","it":"Tipo di categoria non valido","pl":"Nieprawidłowy rodzaj kategorii","ro":"Tip de categorie nevalid"},"error:invalid_alert_kind":{"en":"Invalid alert type","bg":"Невалиден вид известие","de":"Ungültige Hinweisart","es":"Tipo de aviso no válido","fr":"Type d’alerte non valide","it":"Tipo di avviso non valido","pl":"Nieprawidłowy rodzaj powiadomienia","ro":"Tip de notificare nevalid"},"error:too_many_rows":{"en":"At most 2000 rows at a time","bg":"Най-много 2000 реда наведнъж","de":"Höchstens 2000 Zeilen auf einmal","es":"Como máximo 2000 filas a la vez","fr":"2000 lignes au maximum à la fois","it":"Al massimo 2000 righe alla volta","pl":"Najwyżej 2000 wierszy naraz","ro":"Cel mult 2000 de rânduri odată"},"error:delete_manual_assets_only":{"en":"Only manual or imported assets can be deleted","bg":"Може да се трият само ръчни или импортирани активи","de":"Nur manuelle oder importierte Anlagen können gelöscht werden","es":"Solo se pueden eliminar activos manuales o importados","fr":"Seuls les actifs manuels ou importés peuvent être supprimés","it":"Si possono eliminare solo asset manuali o importati","pl":"Można usuwać tylko aktywa ręczne lub zaimportowane","ro":"Se pot șterge doar activele manuale sau importate"},"error:missing_platform":{"en":"The platform name is missing","bg":"Липсва име на платформата","de":"Der Plattformname fehlt","es":"Falta el nombre de la plataforma","fr":"Le nom de la plateforme est manquant","it":"Manca il nome della piattaforma","pl":"Brakuje nazwy platformy","ro":"Lipsește numele platformei"},"error:category_not_found":{"en":"The category wasn't found","bg":"Категорията не е намерена","de":"Die Kategorie wurde nicht gefunden","es":"No se encontró la categoría","fr":"La catégorie est introuvable","it":"Categoria non trovata","pl":"Nie znaleziono kategorii","ro":"Categoria nu a fost găsită"},"error:notification_not_found":{"en":"The notification wasn't found","bg":"Известието не е намерено","de":"Die Benachrichtigung wurde nicht gefunden","es":"No se encontró la notificación","fr":"La notification est introuvable","it":"Notifica non trovata","pl":"Nie znaleziono powiadomienia","ro":"Notificarea nu a fost găsită"},"error:choose_account":{"en":"Choose an account","bg":"Изберете сметка","de":"Wähle ein Konto","es":"Elige una cuenta","fr":"Choisissez un compte","it":"Scegli un conto","pl":"Wybierz konto","ro":"Alege un cont"},"error:day_range":{"en":"The day must be between 1 and 28","bg":"Денят трябва да е между 1 и 28","de":"Der Tag muss zwischen 1 und 28 liegen","es":"El día debe estar entre 1 y 28","fr":"Le jour doit être compris entre 1 et 28","it":"Il giorno deve essere tra 1 e 28","pl":"Dzień musi być między 1 a 28","ro":"Ziua trebuie să fie între 1 și 28"},"error:category_exists":{"en":"A category with this name already exists","bg":"Вече има категория с това име","de":"Es gibt bereits eine Kategorie mit diesem Namen","es":"Ya existe una categoría con este nombre","fr":"Une catégorie porte déjà ce nom","it":"Esiste già una categoria con questo nome","pl":"Kategoria o tej nazwie już istnieje","ro":"Există deja o categorie cu acest nume"},"error:invalid_language":{"en":"Unsupported language","bg":"Неподдържан език","de":"Nicht unterstützte Sprache","es":"Idioma no admitido","fr":"Langue non prise en charge","it":"Lingua non supportata","pl":"Nieobsługiwany język","ro":"Limbă neacceptată"},"error:invalid_action":{"en":"Invalid action","bg":"Невалидно действие","de":"Ungültige Aktion","es":"Acción no válida","fr":"Action non valide","it":"Azione non valida","pl":"Nieprawidłowe działanie","ro":"Acțiune nevalidă"},"error:invalid_country":{"en":"Choose a country.","bg":"Изберете държава.","de":"Wähle ein Land.","es":"Elige un país.","fr":"Choisissez un pays.","it":"Scegli un paese.","pl":"Wybierz kraj.","ro":"Alege o țară."},"error:invalid_state":{"en":"This bank approval is too old or was already used. Start again from KontoMate.","bg":"Това одобрение от банката е старо или вече е използвано. Започнете отново от KontoMate.","de":"Diese Bankfreigabe ist zu alt oder wurde schon benutzt. Starte erneut in KontoMate.","es":"Esta aprobación del banco es antigua o ya se usó. Empieza de nuevo desde KontoMate.","fr":"Cette autorisation bancaire est trop ancienne ou déjà utilisée. Recommencez depuis KontoMate.","it":"Questa approvazione della banca è vecchia o già usata. Ricomincia da KontoMate.","pl":"To zatwierdzenie banku jest za stare lub już użyte. Zacznij od nowa w KontoMate.","ro":"Această aprobare a băncii e prea veche sau a fost deja folosită. Reîncepe din KontoMate."},"error:internal_error":{"en":"Something went wrong in KontoMate. Try again. If it keeps happening, restart the app.","bg":"Нещо се обърка в KontoMate. Опитайте отново. Ако се повтаря, рестартирайте приложението.","de":"In KontoMate ist etwas schiefgelaufen. Versuche es erneut. Wenn es immer wieder passiert, starte die App neu.","es":"Algo ha fallado en KontoMate. Inténtalo de nuevo. Si sigue pasando, reinicia la aplicación.","fr":"Un problème est survenu dans KontoMate. Réessayez. Si cela se répète, redémarrez l’application.","it":"Qualcosa è andato storto in KontoMate. Riprova. Se continua a succedere, riavvia l’app.","pl":"Coś poszło nie tak w KontoMate. Spróbuj ponownie. Jeśli to się powtarza, uruchom aplikację ponownie.","ro":"Ceva nu a mers bine în KontoMate. Încearcă din nou. Dacă se repetă, repornește aplicația."},"error:invalid_import_kind":{"en":"Invalid import type","bg":"Невалиден вид импорт","de":"Ungültige Importart","es":"Tipo de importación no válido","fr":"Type d’import non valide","it":"Tipo di importazione non valido","pl":"Nieprawidłowy rodzaj importu","ro":"Tip de import nevalid"},"error:import_too_long":{"en":"This statement is too long for one import (at most 10 PDF pages or 300 CSV rows). Download it month by month.","bg":"Извлечението е твърде дълго за един импорт (най-много 10 страници PDF или 300 реда CSV). Изтеглете го месец по месец.","de":"Dieser Auszug ist für einen Import zu lang (höchstens 10 PDF-Seiten oder 300 CSV-Zeilen). Lade ihn Monat für Monat herunter.","es":"Este extracto es demasiado largo para una importación (máximo 10 páginas PDF o 300 filas CSV). Descárgalo mes a mes.","fr":"Ce relevé est trop long pour un import (au plus 10 pages PDF ou 300 lignes CSV). Téléchargez-le mois par mois.","it":"Questo estratto è troppo lungo per un’importazione (al massimo 10 pagine PDF o 300 righe CSV). Scaricalo mese per mese.","pl":"Ten wyciąg jest za długi na jeden import (najwyżej 10 stron PDF lub 300 wierszy CSV). Pobieraj go miesiąc po miesiącu.","ro":"Acest extras este prea lung pentru un import (cel mult 10 pagini PDF sau 300 de rânduri CSV). Descarcă-l lună de lună."},"error:import_file_types":{"en":"PDF, CSV, Excel, XML or a photo only","bg":"Само PDF, CSV, Excel, XML или снимка","de":"Nur PDF, CSV, Excel, XML oder ein Foto","es":"Solo PDF, CSV, Excel, XML o una foto","fr":"PDF, CSV, Excel, XML ou une photo uniquement","it":"Solo PDF, CSV, Excel, XML o una foto","pl":"Tylko PDF, CSV, Excel, XML lub zdjęcie","ro":"Doar PDF, CSV, Excel, XML sau o fotografie"},"error:images_only":{"en":"Photos only (JPEG, PNG, WebP, GIF)","bg":"Позволени са само снимки (JPEG, PNG, WebP, GIF)","de":"Nur Fotos (JPEG, PNG, WebP, GIF)","es":"Solo fotos (JPEG, PNG, WebP, GIF)","fr":"Photos uniquement (JPEG, PNG, WebP, GIF)","it":"Solo foto (JPEG, PNG, WebP, GIF)","pl":"Tylko zdjęcia (JPEG, PNG, WebP, GIF)","ro":"Doar fotografii (JPEG, PNG, WebP, GIF)"},"error:empty_message":{"en":"Empty message","bg":"Празно съобщение","de":"Leere Nachricht","es":"Mensaje vacío","fr":"Message vide","it":"Messaggio vuoto","pl":"Pusta wiadomość","ro":"Mesaj gol"},"error:message_too_long":{"en":"The message is too long","bg":"Съобщението е твърде дълго","de":"Die Nachricht ist zu lang","es":"El mensaje es demasiado largo","fr":"Le message est trop long","it":"Il messaggio è troppo lungo","pl":"Wiadomość jest za długa","ro":"Mesajul este prea lung"},"error:too_many_images":{"en":"At most {param} photos","bg":"Най-много {param} снимки","de":"Höchstens {param} Fotos","es":"Como máximo {param} fotos","fr":"{param} photos au maximum","it":"Al massimo {param} foto","pl":"Najwyżej {param} zdjęcia","ro":"Cel mult {param} fotografii"},"error:assistant_failed":{"en":"The assistant couldn’t answer. Try again in a moment.","bg":"Асистентът не успя да отговори. Опитайте отново след малко.","de":"Der Assistent konnte nicht antworten. Versuch es gleich noch einmal.","es":"El asistente no pudo responder. Inténtalo de nuevo en un momento.","fr":"L’assistant n’a pas pu répondre. Réessayez dans un instant.","it":"L’assistente non è riuscito a rispondere. Riprova tra poco.","pl":"Asystent nie mógł odpowiedzieć. Spróbuj za chwilę.","ro":"Asistentul nu a putut răspunde. Încearcă din nou peste puțin timp."},"error:voice_unrecognized":{"en":"The voice wasn’t recognized. Try again.","bg":"Гласът не беше разпознат. Опитайте отново.","de":"Die Sprache wurde nicht erkannt. Versuch es noch einmal.","es":"No se reconoció la voz. Inténtalo de nuevo.","fr":"La voix n’a pas été reconnue. Réessayez.","it":"La voce non è stata riconosciuta. Riprova.","pl":"Nie rozpoznano głosu. Spróbuj ponownie.","ro":"Vocea nu a fost recunoscută. Încearcă din nou."},"error:import_unreadable":{"en":"The file couldn’t be read. Try a clearer photo, a PDF with text (not scanned) or a CSV.","bg":"Файлът не беше прочетен. Опитайте с по-ясна снимка, PDF с текст (не сканиран) или CSV.","de":"Die Datei konnte nicht gelesen werden. Versuch es mit einem schärferen Foto, einem PDF mit Text (nicht gescannt) oder einer CSV.","es":"No se pudo leer el archivo. Prueba con una foto más nítida, un PDF con texto (no escaneado) o un CSV.","fr":"Le fichier n’a pas pu être lu. Essayez une photo plus nette, un PDF avec du texte (non scanné) ou un CSV.","it":"Impossibile leggere il file. Prova con una foto più nitida, un PDF con testo (non scansionato) o un CSV.","pl":"Nie udało się odczytać pliku. Spróbuj wyraźniejszego zdjęcia, PDF z tekstem (nie skanu) albo CSV.","ro":"Fișierul nu a putut fi citit. Încearcă o fotografie mai clară, un PDF cu text (nu scanat) sau un CSV."},"error:demo_download":{"en":"Not in the online demo. Download KontoMate (free) to use this.","bg":"Не е в онлайн демото. Изтеглете KontoMate (безплатно), за да го ползвате.","de":"Nicht in der Online-Demo. Lade KontoMate (kostenlos), um das zu nutzen.","es":"No está en la demo en línea. Descarga KontoMate (gratis) para usarlo.","fr":"Pas dans la démo en ligne. Téléchargez KontoMate (gratuit) pour l’utiliser.","it":"Non nella demo online. Scarica KontoMate (gratis) per usarlo.","pl":"Niedostępne w demo online. Pobierz KontoMate (za darmo), by z tego korzystać.","ro":"Nu e în demo-ul online. Descarcă KontoMate (gratuit) ca să folosești asta."},"error:import_account_only":{"en":"Choose one of your imported bank or credit card accounts","bg":"Изберете една от вашите импортирани банкови сметки или кредитни карти","de":"Wähle eines deiner importierten Bank- oder Kreditkartenkonten","es":"Elige una de tus cuentas bancarias o tarjetas importadas","fr":"Choisissez l’un de vos comptes bancaires ou cartes importés","it":"Scegli uno dei tuoi conti bancari o carte importati","pl":"Wybierz jedno ze swoich zaimportowanych kont bankowych lub kart","ro":"Alege unul dintre conturile bancare sau cardurile importate"},"error:merge_same_account":{"en":"Choose a different account to merge into","bg":"Изберете друга сметка за обединяване","de":"Wähle ein anderes Konto zum Zusammenführen","es":"Elige otra cuenta con la que unir","fr":"Choisissez un autre compte pour fusionner","it":"Scegli un altro conto a cui unire","pl":"Wybierz inne konto do połączenia","ro":"Alege alt cont cu care să unești"},"error:merge_currency_mismatch":{"en":"Only accounts in the same currency can be merged","bg":"Само сметки в една и съща валута могат да се обединят","de":"Nur Konten in derselben Währung lassen sich zusammenführen","es":"Solo se pueden unir cuentas en la misma moneda","fr":"Seuls les comptes dans la même devise peuvent être fusionnés","it":"Si possono unire solo conti nella stessa valuta","pl":"Połączyć można tylko konta w tej samej walucie","ro":"Doar conturile în aceeași monedă pot fi unite"},"error:invalid_iban":{"en":"Not a valid IBAN","bg":"Невалиден IBAN","de":"Keine gültige IBAN","es":"IBAN no válido","fr":"IBAN non valide","it":"IBAN non valido","pl":"Nieprawidłowy IBAN","ro":"IBAN nevalid"},"error:invalid_account_kind":{"en":"Not a valid account type","bg":"Невалиден вид сметка","de":"Ungültige Kontoart","es":"Tipo de cuenta no válido","fr":"Type de compte non valide","it":"Tipo di conto non valido","pl":"Nieprawidłowy rodzaj konta","ro":"Tip de cont nevalid"},"error:account_exists":{"en":"You already have this account","bg":"Вече имате тази сметка","de":"Dieses Konto hast du schon","es":"Ya tienes esta cuenta","fr":"Vous avez déjà ce compte","it":"Hai già questo conto","pl":"Masz już to konto","ro":"Ai deja acest cont"},"error:owed_missing":{"en":"Say first whether you owe this balance, then mark the account as a credit card","bg":"Първо посочете дали дължите това салдо, после отбележете сметката като кредитна карта","de":"Gib zuerst an, ob du diesen Saldo schuldest, und markiere das Konto dann als Kreditkarte","es":"Indica primero si debes este saldo y después marca la cuenta como tarjeta de crédito","fr":"Indiquez d’abord si vous devez ce solde, puis marquez le compte comme carte de crédit","it":"Indica prima se devi questo saldo, poi segna il conto come carta di credito","pl":"Najpierw zaznacz, czy to saldo jest do spłaty, a potem oznacz konto jako kartę kredytową","ro":"Spune mai întâi dacă datorezi acest sold, apoi marchează contul drept card de credit"},"error:invalid_period":{"en":"Not a valid period","bg":"Невалиден период","de":"Ungültiger Zeitraum","es":"Periodo no válido","fr":"Période non valide","it":"Periodo non valido","pl":"Nieprawidłowy okres","ro":"Perioadă nevalidă"},"error:not_a_transfer":{"en":"These two can't be a transfer: they need opposite, matching amounts in two different accounts, at most 30 days apart","bg":"Тези две не могат да са превод: нужни са противоположни еднакви суми в две различни сметки, най-много 30 дни една от друга","de":"Diese beiden können keine Überweisung sein: Es braucht gleiche, gegenläufige Beträge auf zwei verschiedenen Konten, höchstens 30 Tage auseinander","es":"Estos dos no pueden ser una transferencia: hacen falta importes iguales y opuestos en dos cuentas distintas, con 30 días de diferencia como máximo","fr":"Ces deux opérations ne peuvent pas être un virement : il faut des montants égaux et opposés sur deux comptes différents, à 30 jours d’écart au plus","it":"Questi due non possono essere un trasferimento: servono importi uguali e opposti su due conti diversi, a non più di 30 giorni di distanza","pl":"Te dwie operacje nie mogą być przelewem: potrzebne są przeciwne, równe kwoty na dwóch różnych kontach, najwyżej 30 dni od siebie","ro":"Acestea două nu pot fi un transfer: e nevoie de sume egale și opuse în două conturi diferite, la cel mult 30 de zile distanță"},"error:transfer_already_linked":{"en":"One of them is already linked to another transfer","bg":"Едното вече е свързано с друг превод","de":"Eine davon ist schon mit einer anderen Überweisung verknüpft","es":"Una de ellas ya está vinculada a otra transferencia","fr":"L’une d’elles est déjà reliée à un autre virement","it":"Uno dei due è già collegato a un altro trasferimento","pl":"Jedna z nich jest już połączona z innym przelewem","ro":"Una dintre ele e deja legată de alt transfer"},"error:transfer_not_linked":{"en":"This transaction isn't linked as a transfer","bg":"Тази транзакция не е свързана като превод","de":"Diese Buchung ist nicht als Überweisung verknüpft","es":"Este movimiento no está vinculado como transferencia","fr":"Cette opération n’est pas reliée comme virement","it":"Questo movimento non è collegato come trasferimento","pl":"Ta transakcja nie jest połączona jako przelew","ro":"Această tranzacție nu e legată ca transfer"},"error:no_transfer_category":{"en":"There is no transfer category to use","bg":"Няма категория за преводи","de":"Es gibt keine Kategorie für Überweisungen","es":"No hay ninguna categoría de transferencias","fr":"Aucune catégorie de virements","it":"Non c’è nessuna categoria per i trasferimenti","pl":"Brak kategorii przelewów","ro":"Nu există o categorie pentru transferuri"},"error:ai_not_configured":{"en":"Add an AI key in Settings → AI to use this.","bg":"Добавете AI ключ в Настройки → AI, за да ползвате това.","de":"Füge unter Einstellungen → KI einen Schlüssel hinzu, um das zu nutzen.","es":"Añade una clave en Ajustes → IA para usar esto.","fr":"Ajoutez une clé dans Paramètres → IA pour utiliser ceci.","it":"Aggiungi una chiave in Impostazioni → IA per usarlo.","pl":"Dodaj klucz w Ustawienia → AI, aby z tego korzystać.","ro":"Adaugă o cheie în Setări → AI pentru a folosi asta."},"error:ai_key_invalid":{"en":"The AI service refused the key. Check it in Settings → AI.","bg":"AI услугата отказа ключа. Проверете го в Настройки → AI.","de":"Der KI-Dienst hat den Schlüssel abgelehnt. Prüfe ihn unter Einstellungen → KI.","es":"El servicio de IA rechazó la clave. Revísala en Ajustes → IA.","fr":"Le service d’IA a refusé la clé. Vérifiez-la dans Paramètres → IA.","it":"Il servizio di IA ha rifiutato la chiave. Controllala in Impostazioni → IA.","pl":"Usługa AI odrzuciła klucz. Sprawdź go w Ustawienia → AI.","ro":"Serviciul AI a refuzat cheia. Verific-o în Setări → AI."},"error:ai_no_credit":{"en":"Your AI account is out of credit. Top it up with the AI service.","bg":"Кредитът в AI акаунта ви свърши. Заредете го при AI услугата.","de":"Dein KI-Konto hat kein Guthaben mehr. Lade es beim KI-Dienst auf.","es":"Tu cuenta de IA no tiene saldo. Recárgala en el servicio de IA.","fr":"Votre compte d’IA n’a plus de crédit. Rechargez-le auprès du service.","it":"Il tuo account IA ha finito il credito. Ricaricalo presso il servizio.","pl":"Na koncie AI skończyły się środki. Doładuj je w usłudze AI.","ro":"Contul AI a rămas fără credit. Reîncarcă-l la serviciul AI."},"error:ai_rate_limited":{"en":"The AI service is busy. Try again in a minute.","bg":"AI услугата е натоварена. Опитайте след минута.","de":"Der KI-Dienst ist ausgelastet. Versuche es in einer Minute erneut.","es":"El servicio de IA está ocupado. Inténtalo en un minuto.","fr":"Le service d’IA est saturé. Réessayez dans une minute.","it":"Il servizio di IA è occupato. Riprova tra un minuto.","pl":"Usługa AI jest zajęta. Spróbuj za minutę.","ro":"Serviciul AI e ocupat. Încearcă peste un minut."},"error:ai_model_unknown":{"en":"The AI service doesn’t know this model. Check the model name in Settings → AI.","bg":"AI услугата не познава този модел. Проверете името в Настройки → AI.","de":"Der KI-Dienst kennt dieses Modell nicht. Prüfe den Namen unter Einstellungen → KI.","es":"El servicio de IA no conoce este modelo. Revisa el nombre en Ajustes → IA.","fr":"Le service d’IA ne connaît pas ce modèle. Vérifiez le nom dans Paramètres → IA.","it":"Il servizio di IA non conosce questo modello. Controlla il nome in Impostazioni → IA.","pl":"Usługa AI nie zna tego modelu. Sprawdź nazwę w Ustawienia → AI.","ro":"Serviciul AI nu cunoaște acest model. Verifică numele în Setări → AI."},"error:ai_unreachable":{"en":"Can’t reach the AI service. Check your internet connection or the server address.","bg":"Няма връзка с AI услугата. Проверете интернета или адреса на сървъра.","de":"Der KI-Dienst ist nicht erreichbar. Prüfe die Internetverbindung oder die Serveradresse.","es":"No se puede conectar con el servicio de IA. Revisa la conexión o la dirección del servidor.","fr":"Impossible de joindre le service d’IA. Vérifiez la connexion ou l’adresse du serveur.","it":"Impossibile raggiungere il servizio di IA. Controlla la connessione o l’indirizzo del server.","pl":"Brak połączenia z usługą AI. Sprawdź internet lub adres serwera.","ro":"Serviciul AI nu poate fi contactat. Verifică internetul sau adresa serverului."},"error:ai_timeout":{"en":"The AI took too long to answer. Try again, use a smaller file, or choose a faster model.","bg":"AI отговаря твърде бавно. Опитайте отново, използвайте по-малък файл или изберете по-бърз модел.","de":"Die KI hat zu lange für die Antwort gebraucht. Versuche es erneut, nimm eine kleinere Datei oder wähle ein schnelleres Modell.","es":"La IA tardó demasiado en responder. Inténtalo de nuevo, usa un archivo más pequeño o elige un modelo más rápido.","fr":"L’IA a mis trop de temps à répondre. Réessayez, utilisez un fichier plus petit ou choisissez un modèle plus rapide.","it":"L’IA ha impiegato troppo tempo a rispondere. Riprova, usa un file più piccolo o scegli un modello più veloce.","pl":"AI odpowiadała zbyt długo. Spróbuj ponownie, użyj mniejszego pliku albo wybierz szybszy model.","ro":"AI-ul a răspuns prea greu. Încearcă din nou, folosește un fișier mai mic sau alege un model mai rapid."},"error:ai_failed":{"en":"The AI service returned an error. Try again in a moment.","bg":"AI услугата върна грешка. Опитайте отново след малко.","de":"Der KI-Dienst hat einen Fehler gemeldet. Versuche es gleich noch einmal.","es":"El servicio de IA devolvió un error. Inténtalo de nuevo en un momento.","fr":"Le service d’IA a renvoyé une erreur. Réessayez dans un instant.","it":"Il servizio di IA ha restituito un errore. Riprova tra poco.","pl":"Usługa AI zwróciła błąd. Spróbuj za chwilę.","ro":"Serviciul AI a returnat o eroare. Încearcă din nou imediat."},"error:ai_bad_answer":{"en":"The AI’s answer couldn’t be read. Try again, or choose another model.","bg":"Отговорът на AI не можа да се прочете. Опитайте отново или изберете друг модел.","de":"Die Antwort der KI war nicht lesbar. Versuche es erneut oder wähle ein anderes Modell.","es":"No se pudo leer la respuesta de la IA. Inténtalo otra vez o elige otro modelo.","fr":"La réponse de l’IA est illisible. Réessayez ou choisissez un autre modèle.","it":"Non è stato possibile leggere la risposta dell’IA. Riprova o scegli un altro modello.","pl":"Nie udało się odczytać odpowiedzi AI. Spróbuj ponownie lub wybierz inny model.","ro":"Răspunsul AI nu a putut fi citit. Încearcă din nou sau alege alt model."},"error:ai_answer_cut":{"en":"The AI’s answer was cut off because it was too long. Try a smaller file, or a model that can write longer answers.","bg":"Отговорът на AI беше прекъснат, защото е твърде дълъг. Опитайте с по-малък файл или с модел, който пише по-дълги отговори.","de":"Die Antwort der KI wurde abgeschnitten, weil sie zu lang war. Versuche es mit einer kleineren Datei oder einem Modell, das längere Antworten schreiben kann.","es":"La respuesta de la IA se cortó por ser demasiado larga. Prueba con un archivo más pequeño o con un modelo que pueda escribir respuestas más largas.","fr":"La réponse de l’IA a été coupée car elle était trop longue. Essayez un fichier plus petit ou un modèle capable d’écrire des réponses plus longues.","it":"La risposta dell’IA è stata interrotta perché troppo lunga. Prova con un file più piccolo o con un modello che può scrivere risposte più lunghe.","pl":"Odpowiedź AI została ucięta, bo była za długa. Spróbuj z mniejszym plikiem albo z modelem, który potrafi pisać dłuższe odpowiedzi.","ro":"Răspunsul AI a fost tăiat pentru că era prea lung. Încearcă un fișier mai mic sau un model care poate scrie răspunsuri mai lungi."},"error:ai_invalid_url":{"en":"Enter the server address as http://… or https://….","bg":"Въведете адреса като http://… или https://….","de":"Gib die Serveradresse als http://… oder https://… ein.","es":"Escribe la dirección como http://… o https://….","fr":"Saisissez l’adresse sous la forme http://… ou https://….","it":"Inserisci l’indirizzo come http://… o https://….","pl":"Podaj adres jako http://… lub https://….","ro":"Introdu adresa ca http://… sau https://…."},"error:ai_insecure_url":{"en":"Plain http:// is only for a model on this computer or your home network. For any other server use https://, so your key and data travel encrypted.","bg":"Обикновен http:// е само за модел на този компютър или в домашната ви мрежа. За всеки друг сървър използвайте https://, за да пътуват ключът и данните ви криптирани.","de":"Einfaches http:// ist nur für ein Modell auf diesem Computer oder in deinem Heimnetz. Für jeden anderen Server nimm https://, damit Schlüssel und Daten verschlüsselt übertragen werden.","es":"http:// sin cifrar solo sirve para un modelo en este ordenador o en tu red doméstica. Para cualquier otro servidor usa https://, así tu clave y tus datos viajan cifrados.","fr":"Le http:// simple est réservé à un modèle sur cet ordinateur ou sur votre réseau domestique. Pour tout autre serveur, utilisez https:// pour que votre clé et vos données voyagent chiffrées.","it":"Il semplice http:// è solo per un modello su questo computer o sulla rete di casa. Per qualsiasi altro server usa https://, così chiave e dati viaggiano cifrati.","pl":"Zwykły http:// jest tylko dla modelu na tym komputerze lub w sieci domowej. Dla każdego innego serwera użyj https://, aby klucz i dane były przesyłane w formie zaszyfrowanej.","ro":"http:// simplu e doar pentru un model pe acest calculator sau în rețeaua de acasă. Pentru orice alt server folosește https://, ca cheia și datele să circule criptate."},"error:ai_invalid_model":{"en":"That doesn’t look like a model name.","bg":"Това не прилича на име на модел.","de":"Das sieht nicht nach einem Modellnamen aus.","es":"Eso no parece un nombre de modelo.","fr":"Cela ne ressemble pas à un nom de modèle.","it":"Non sembra il nome di un modello.","pl":"To nie wygląda na nazwę modelu.","ro":"Nu pare un nume de model."},"error:ai_invalid_key":{"en":"That doesn’t look like an API key.","bg":"Това не прилича на API ключ.","de":"Das sieht nicht nach einem API-Schlüssel aus.","es":"Eso no parece una clave de API.","fr":"Cela ne ressemble pas à une clé d’API.","it":"Non sembra una chiave API.","pl":"To nie wygląda na klucz API.","ro":"Nu pare o cheie API."},"error:ai_key_missing":{"en":"Paste your OpenRouter key.","bg":"Поставете вашия OpenRouter ключ.","de":"Füge deinen OpenRouter-Schlüssel ein.","es":"Pega tu clave de OpenRouter.","fr":"Collez votre clé OpenRouter.","it":"Incolla la tua chiave OpenRouter.","pl":"Wklej swój klucz OpenRouter.","ro":"Lipește cheia OpenRouter."},"error:not_available":{"en":"This isn’t available here.","bg":"Това не е налично тук.","de":"Das ist hier nicht verfügbar.","es":"Esto no está disponible aquí.","fr":"Ce n’est pas disponible ici.","it":"Non è disponibile qui.","pl":"To nie jest tu dostępne.","ro":"Nu este disponibil aici."},"error:invalid_limit":{"en":"Enter a whole number from 1 to 10,000.","bg":"Въведете цяло число от 1 до 10 000.","de":"Gib eine ganze Zahl von 1 bis 10.000 ein.","es":"Escribe un número entero de 1 a 10.000.","fr":"Saisissez un nombre entier de 1 à 10 000.","it":"Inserisci un numero intero da 1 a 10.000.","pl":"Podaj liczbę całkowitą od 1 do 10 000.","ro":"Introdu un număr întreg între 1 și 10.000."},"error:wrong_password":{"en":"Wrong password.","bg":"Грешна парола.","de":"Falsches Passwort.","es":"Contraseña incorrecta.","fr":"Mot de passe incorrect.","it":"Password errata.","pl":"Błędne hasło.","ro":"Parolă greșită."},"error:lock_wait":{"en":"Too many wrong passwords. Wait 30 seconds and try again.","bg":"Твърде много грешни пароли. Изчакайте 30 секунди и опитайте отново.","de":"Zu viele falsche Passwörter. Warte 30 Sekunden und versuche es erneut.","es":"Demasiadas contraseñas incorrectas. Espera 30 segundos y vuelve a intentarlo.","fr":"Trop de mots de passe incorrects. Attendez 30 secondes et réessayez.","it":"Troppe password errate. Attendi 30 secondi e riprova.","pl":"Za dużo błędnych haseł. Poczekaj 30 sekund i spróbuj ponownie.","ro":"Prea multe parole greșite. Așteaptă 30 de secunde și încearcă din nou."},"error:password_min_length":{"en":"The password needs at least {param} characters.","bg":"Паролата трябва да е поне {param} знака.","de":"Das Passwort braucht mindestens {param} Zeichen.","es":"La contraseña necesita al menos {param} caracteres.","fr":"Le mot de passe doit comporter au moins {param} caractères.","it":"La password deve avere almeno {param} caratteri.","pl":"Hasło musi mieć co najmniej {param} znaków.","ro":"Parola trebuie să aibă cel puțin {param} caractere."},"error:password_too_long":{"en":"The password is too long.","bg":"Паролата е твърде дълга.","de":"Das Passwort ist zu lang.","es":"La contraseña es demasiado larga.","fr":"Le mot de passe est trop long.","it":"La password è troppo lunga.","pl":"Hasło jest za długie.","ro":"Parola este prea lungă."},"error:invalid_idle":{"en":"Choose one of the times in the list.","bg":"Изберете едно от времената в списъка.","de":"Wähle eine der Zeiten aus der Liste.","es":"Elige uno de los tiempos de la lista.","fr":"Choisissez une des durées de la liste.","it":"Scegli uno dei tempi dell’elenco.","pl":"Wybierz jeden z czasów z listy.","ro":"Alege unul dintre timpii din listă."},"error:lock_not_set":{"en":"The app lock is off.","bg":"Заключването е изключено.","de":"Die App-Sperre ist aus.","es":"El bloqueo está desactivado.","fr":"Le verrouillage est désactivé.","it":"Il blocco è disattivato.","pl":"Blokada jest wyłączona.","ro":"Blocarea este dezactivată."},"error:app_locked":{"en":"KontoMate is locked. Unlock it to continue.","bg":"KontoMate е заключен. Отключете го, за да продължите.","de":"KontoMate ist gesperrt. Entsperre es, um fortzufahren.","es":"KontoMate está bloqueado. Desbloquéalo para continuar.","fr":"KontoMate est verrouillé. Déverrouillez-le pour continuer.","it":"KontoMate è bloccato. Sbloccalo per continuare.","pl":"KontoMate jest zablokowany. Odblokuj go, aby kontynuować.","ro":"KontoMate este blocat. Deblochează-l pentru a continua."}}$msg$::jsonb $$;
-- END GENERATED api.messages --

-- Message template in the owner's language with {placeholders} filled: api.tpl('low.title', '{"account":"DSK"}').
-- Falls back to English, then to the key itself.
CREATE OR REPLACE FUNCTION api.tpl(p_key text, p jsonb DEFAULT '{}') RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE m jsonb := api.messages() -> p_key; s text; k text; v text;
BEGIN
  s := coalesce(m ->> api.lang(), m ->> 'en', p_key);
  FOR k, v IN SELECT * FROM jsonb_each_text(coalesce(p, '{}')) LOOP
    s := replace(s, '{' || k || '}', coalesce(v, ''));
  END LOOP;
  RETURN s;
END $$;

-- DB-seeded names (Bulgarian, db/kontomate-schema.sql) in the owner's language; other names as they are.
CREATE OR REPLACE FUNCTION api.seed_name(name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN api.messages() ? ('seed:' || name) THEN api.tpl('seed:' || name) ELSE name END
$$;

-- A stored error code ("bank_access_expired", "binance_key_rights:TRADE") as readable text.
CREATE OR REPLACE FUNCTION api.error_text(code text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN api.messages() ? ('error:' || split_part(code, ':', 1))
    THEN api.tpl('error:' || split_part(code, ':', 1), jsonb_build_object('param', substr(code, length(split_part(code, ':', 1)) + 2)))
    ELSE code END
$$;

-- 'YYYY-MM' (default: current month) → first day.
CREATE OR REPLACE FUNCTION api.month_start(period text) RETURNS date
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF period IS NULL OR period = '' THEN
    RETURN date_trunc('month', current_date)::date;
  END IF;
  IF period !~ '^[0-9]{4}-[0-9]{2}$' THEN
    PERFORM api.fail('invalid_month');
  END IF;
  RETURN to_date(period || '-01', 'YYYY-MM-DD');
END $$;

CREATE OR REPLACE FUNCTION api.current_period() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT to_char(current_date, 'YYYY-MM') $$;

-- Latest price of one unit of an asset in EUR (gold and silver: per gram). NULL while unknown.
CREATE OR REPLACE FUNCTION api.asset_price_eur(aid bigint) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT api.to_eur(pl.price, pl.currency) FROM prices_latest pl WHERE pl.asset_id = aid
$$;

-- An amount in another currency (two decimals).
CREATE OR REPLACE FUNCTION api.amount_in(v numeric, cur text, target text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN upper(cur) = upper(target) THEN round(v, 2)
    ELSE round(api.to_eur(v, cur) / nullif(api.to_eur(1, target), 0), 2) END
$$;

-- What one month of a recurring investment costs, in its own currency: the fixed amount, or for a
-- quantity-based one quantity × the latest price (NULL while there is no price yet).
CREATE OR REPLACE FUNCTION api.recurring_amount(ri recurring_investments) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT coalesce(ri.amount, round(ri.quantity * api.asset_price_eur(ri.asset_id) / nullif(api.to_eur(1, ri.currency), 0), 2))
$$;

-- "300,00 €", or for a quantity-based investment "1 g (≈ 145,00 €)", in the owner's language.
CREATE OR REPLACE FUNCTION api.recurring_label(qty numeric, unit text, est numeric, cur text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN qty IS NULL THEN api.fmt_money(est, cur)
    ELSE CASE WHEN est IS NULL THEN q ELSE api.tpl('recurring.approx', jsonb_build_object('quantity', q, 'amount', api.fmt_money(est, cur))) END
  END
  FROM (SELECT api.tpl(CASE WHEN unit = 'g' THEN 'recurring.grams' ELSE 'recurring.units' END,
    jsonb_build_object('quantity', api.fmt_num(qty, CASE WHEN qty = trunc(qty) THEN 0 ELSE 2 END))) AS q) x
$$;

-- Required text param, trimmed, with a max length.
CREATE OR REPLACE FUNCTION api.req_text(p jsonb, k text, maxlen int DEFAULT 200) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := btrim(coalesce(p->>k, ''));
BEGIN
  IF v = '' THEN PERFORM api.fail('missing_field:' || k); END IF;
  IF length(v) > maxlen THEN PERFORM api.fail('field_too_long:' || k); END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION api.req_num(p jsonb, k text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p->>k IS NULL OR p->>k = '' THEN PERFORM api.fail('missing_field:' || k); END IF;
  RETURN (p->>k)::numeric;
EXCEPTION WHEN invalid_text_representation THEN
  PERFORM api.fail('invalid_number:' || k);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION api.opt_text(p jsonb, k text, maxlen int DEFAULT 500) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := nullif(btrim(coalesce(p->>k, '')), '');
BEGIN
  IF v IS NOT NULL AND length(v) > maxlen THEN PERFORM api.fail('field_too_long:' || k); END IF;
  RETURN v;
END $$;

-- Value checks shared by the write functions (INPUT-CHECKS, 11.11.2026); the app checks the same in
-- src/lib/validate.ts. NULL passes (a required value is req_num's job). NaN and Infinity count as too big.
-- An amount: at most 1e12 either way; negative only where it means something (a transaction, a balance).
CREATE OR REPLACE FUNCTION api.check_amount(v numeric, allow_negative boolean DEFAULT false) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NOT NULL AND (v = 'NaN'::numeric OR abs(v) > 1e12) THEN PERFORM api.fail('invalid_amount'); END IF;
  IF v < 0 AND NOT allow_negative THEN PERFORM api.fail('negative_amount'); END IF;
  RETURN v;
END $$;

-- A quantity (units, grams): more than 0 and at most 1e12.
CREATE OR REPLACE FUNCTION api.check_quantity(v numeric) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NOT NULL AND (v = 'NaN'::numeric OR v <= 0 OR v > 1e12) THEN PERFORM api.fail('invalid_quantity'); END IF;
  RETURN v;
END $$;

-- A percentage: more than 0 and at most hi (100 for a price move, 1000 for "budget used").
CREATE OR REPLACE FUNCTION api.check_percent(v numeric, hi numeric DEFAULT 100) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NOT NULL AND (v = 'NaN'::numeric OR v <= 0 OR v > hi) THEN PERFORM api.fail('invalid_percent:' || hi::int); END IF;
  RETURN v;
END $$;

-- A date between 1900 and 2100 (a year typed as "12" becomes 0012 and stops here).
CREATE OR REPLACE FUNCTION api.check_date(d date) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF d IS NOT NULL AND (d < DATE '1900-01-01' OR d > DATE '2100-12-31') THEN PERFORM api.fail('invalid_date'); END IF;
  RETURN d;
END $$;

-- An optional YYYY-MM-DD param: NULL when empty, else a real date in range (invalid_date otherwise).
CREATE OR REPLACE FUNCTION api.opt_date(p jsonb, k text) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE s text := nullif(btrim(coalesce(p->>k, '')), ''); d date;
BEGIN
  IF s IS NULL THEN RETURN NULL; END IF;
  IF s !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN PERFORM api.fail('invalid_date'); END IF;
  BEGIN d := s::date; EXCEPTION WHEN others THEN PERFORM api.fail('invalid_date'); END;
  RETURN api.check_date(d);
END $$;

-- An optional number param: NULL when empty, invalid_number:<k> when it isn't one.
CREATE OR REPLACE FUNCTION api.opt_num(p jsonb, k text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF nullif(btrim(coalesce(p->>k, '')), '') IS NULL THEN RETURN NULL; END IF;
  RETURN api.req_num(p, k);
END $$;

-- The currency of something typed or sent by a tool. Leva are refused: the user enters the euros. (What a file, a bank or a
-- platform says in leva is converted first: api.no_leva.)
CREATE OR REPLACE FUNCTION api.currency(p jsonb, k text, dflt text DEFAULT 'EUR') RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := upper(btrim(coalesce(nullif(p->>k, ''), dflt)));
BEGIN
  IF v = 'BGN' THEN PERFORM api.fail('use_euro'); END IF;
  IF v !~ '^[A-Z]{3,5}$' THEN PERFORM api.fail('invalid_currency:' || k); END IF;
  RETURN v;
END $$;

-- Normalised merchant key used by category rules and subscription detection.
CREATE OR REPLACE FUNCTION api.merchant_key(counterparty text, description text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(lower(coalesce(nullif(btrim(counterparty), ''), description, '')), '[^[:alpha:]]+', ' ', 'g'))
$$;

-- Create a notification once per dedupe_key. Returns the new row, or NULL if it already existed.
-- Text a user typed (a car or investment name) can end up in a notification and in the e-mail subject: line
-- breaks and other control characters become spaces, so nothing can add an e-mail header line.
CREATE OR REPLACE FUNCTION api.one_line(v text, maxlen int) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT left(btrim(regexp_replace(coalesce(v, ''), '[[:cntrl:]]+', ' ', 'g')), maxlen)
$$;

CREATE OR REPLACE FUNCTION api.notify(p_kind text, p_title text, p_body text, p_link text DEFAULT NULL, p_dedupe text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r notifications;
BEGIN
  INSERT INTO notifications (kind, title, body, link, dedupe_key)
  VALUES (p_kind, api.one_line(p_title, 200), left(regexp_replace(coalesce(p_body, ''), '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', '', 'g'), 4000), p_link, p_dedupe)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING
  RETURNING * INTO r;
  IF r.id IS NULL THEN RETURN NULL; END IF;
  RETURN to_jsonb(r);
END $$;

-- ===========================================================================
-- Views
-- ===========================================================================

-- Views run with the caller's rights (security_invoker), so row-level security applies through them.
-- Dropped first: CREATE OR REPLACE can't move columns (v_transactions has t.*, and user_id was added
-- at the end of transactions on DBs from before multi-user). Nothing depends on them but functions.
DROP VIEW IF EXISTS api.v_transactions;
DROP VIEW IF EXISTS api.v_positions;
DROP VIEW IF EXISTS api.v_balances;
CREATE VIEW api.v_balances WITH (security_invoker = true) AS
SELECT a.id AS account_id, b.as_of, b.amount, b.currency
FROM accounts a
CROSS JOIN LATERAL (SELECT s.as_of, s.amount, s.currency FROM balance_snapshots s WHERE s.account_id = a.id ORDER BY s.as_of DESC LIMIT 1) b;

-- One row per holding with its value. Price priority:
--   market price (coingecko / twelvedata / metals / manual) → platform-reported value →
--   platform price × quantity → any stored price × quantity.
CREATE VIEW api.v_positions WITH (security_invoker = true) AS
WITH h AS (
  SELECT
    h.id, h.account_id, h.asset_id, h.quantity, h.avg_cost, h.cost_currency, h.note, h.updated_at,
    a.symbol, a.name AS asset_name, a.asset_class, a.unit, a.price_source, a.currency AS asset_currency,
    acc.name AS account_name, acc.is_hidden, c.provider, c.name AS platform,
    pl.price AS market_price, pl.currency AS market_currency, pl.change_24h_pct,
    CASE
      WHEN pl.price IS NOT NULL AND a.price_source IN ('coingecko', 'twelvedata', 'metals', 'manual') THEN h.quantity * pl.price
      WHEN h.provider_value IS NOT NULL THEN h.provider_value
      WHEN h.provider_price IS NOT NULL THEN h.quantity * h.provider_price
      WHEN pl.price IS NOT NULL THEN h.quantity * pl.price
    END AS value,
    CASE
      WHEN pl.price IS NOT NULL AND a.price_source IN ('coingecko', 'twelvedata', 'metals', 'manual') THEN pl.currency
      WHEN h.provider_value IS NOT NULL THEN h.provider_value_currency
      WHEN h.provider_price IS NOT NULL THEN h.provider_price_currency
      WHEN pl.price IS NOT NULL THEN pl.currency
    END AS value_currency,
    coalesce(
      CASE WHEN a.price_source IN ('coingecko', 'twelvedata', 'metals', 'manual') THEN pl.price END,
      h.provider_price, pl.price
    ) AS price,
    coalesce(
      CASE WHEN a.price_source IN ('coingecko', 'twelvedata', 'metals', 'manual') AND pl.price IS NOT NULL THEN pl.currency END,
      h.provider_price_currency, pl.currency
    ) AS price_currency
  FROM holdings h
  JOIN assets a ON a.id = h.asset_id
  JOIN accounts acc ON acc.id = h.account_id
  JOIN connections c ON c.id = acc.connection_id
  LEFT JOIN prices_latest pl ON pl.asset_id = h.asset_id
  WHERE h.quantity <> 0
)
SELECT h.*,
  round(api.to_eur(h.value, h.value_currency), 2) AS value_eur,
  round(api.to_eur(h.avg_cost * h.quantity, coalesce(h.cost_currency, h.value_currency)), 2) AS cost_eur,
  round(api.to_eur(h.value, h.value_currency) - api.to_eur(h.avg_cost * h.quantity, coalesce(h.cost_currency, h.value_currency)), 2) AS pnl_eur,
  CASE WHEN h.value IS NULL THEN 'no_price' WHEN api.to_eur(h.value, h.value_currency) IS NULL THEN 'no_rate' END AS unvalued
FROM h;

-- Which total a transaction belongs to: the kind of its category ('income', 'expense', 'transfer'); without a
-- category, its sign. So a refund, which sits in the category of the purchase, lowers spending and is not income.
-- Every total in the app uses this rule: v_transactions.flow and flow_eur.
CREATE OR REPLACE FUNCTION api.flow(p_kind text, p_amount numeric) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(p_kind, CASE WHEN p_amount < 0 THEN 'expense' ELSE 'income' END) $$;

-- Transactions with category kind and EUR amount. flow: the total a row belongs to (transfers belong to none);
-- flow_eur: what it adds to that total, so spending is positive and a refund in an expense category negative.
CREATE VIEW api.v_transactions WITH (security_invoker = true) AS
SELECT t.*, cat.name AS category_name, cat.kind AS category_kind,
  acc.name AS account_name, c.provider, c.name AS platform,
  e.amount_eur, f.flow, CASE f.flow WHEN 'expense' THEN -e.amount_eur WHEN 'income' THEN e.amount_eur WHEN 'transfer' THEN e.amount_eur END AS flow_eur
FROM transactions t
JOIN accounts acc ON acc.id = t.account_id
JOIN connections c ON c.id = acc.connection_id
LEFT JOIN categories cat ON cat.id = t.category_id
CROSS JOIN LATERAL (SELECT round(api.to_eur(t.amount, t.currency), 2) AS amount_eur) e
-- a payment without a direction is neither in nor out until the user or the bank says which
CROSS JOIN LATERAL (SELECT CASE WHEN NOT t.direction_unknown THEN api.flow(cat.kind, t.amount) END AS flow) f;

-- ===========================================================================
-- Net worth
-- ===========================================================================

-- unvalued: what the totals leave out, a balance in a currency without a rate or a position without a price.
--   [{ kind: 'account' | 'position' | 'transactions' (api.budget_totals), name, currency, count, reason: 'no_rate' | 'no_price' }]
CREATE OR REPLACE FUNCTION api.net_worth_now() RETURNS jsonb
LANGUAGE sql STABLE AS $$
WITH cash AS (
  SELECT a.name, c.name AS platform, b.currency, b.amount, api.to_eur(b.amount, b.currency) AS eur
  FROM api.v_balances b
  JOIN accounts a ON a.id = b.account_id
  JOIN connections c ON c.id = a.connection_id
  WHERE NOT a.is_hidden AND c.status <> 'revoked'
), pos AS (
  SELECT symbol, asset_class, platform, value_currency AS currency, value_eur AS eur, unvalued
  FROM api.v_positions WHERE NOT is_hidden
), items AS (
  SELECT 'cash'::text AS asset_class, platform, currency, eur FROM cash
  UNION ALL SELECT asset_class, platform, currency, eur FROM pos
)
SELECT jsonb_build_object(
  'total_eur', round(coalesce((SELECT sum(eur) FROM items), 0), 2),
  'cash_eur', round(coalesce((SELECT sum(eur) FROM cash), 0), 2),
  'investments_eur', round(coalesce((SELECT sum(eur) FROM pos), 0), 2),
  'by_class', coalesce((SELECT jsonb_object_agg(asset_class, s) FROM (SELECT asset_class, round(sum(eur), 2) s FROM items GROUP BY 1 HAVING sum(eur) <> 0) x), '{}'),
  'by_platform', coalesce((SELECT jsonb_object_agg(platform, s) FROM (SELECT platform, round(sum(eur), 2) s FROM items GROUP BY 1 HAVING sum(eur) <> 0) x), '{}'),
  'by_currency', coalesce((SELECT jsonb_object_agg(coalesce(currency, '?'), s) FROM (SELECT currency, round(sum(eur), 2) s FROM items GROUP BY 1 HAVING sum(eur) <> 0) x), '{}'),
  'unvalued', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', kind, 'name', name, 'currency', currency, 'count', 1, 'reason', reason) ORDER BY kind, name) FROM (
    SELECT 'account' AS kind, name, currency, 'no_rate' AS reason FROM cash WHERE eur IS NULL AND amount <> 0
    UNION ALL SELECT 'position', symbol, currency, unvalued FROM pos WHERE unvalued IS NOT NULL) u), '[]')
)
$$;

-- Income / expenses (EUR) between two dates, transfers excluded.
CREATE OR REPLACE FUNCTION api.cashflow(d_from date, d_to date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'income_eur', round(coalesce(sum(flow_eur) FILTER (WHERE flow = 'income'), 0), 2),
    'expenses_eur', round(coalesce(sum(flow_eur) FILTER (WHERE flow = 'expense'), 0), 2)
  )
  FROM api.v_transactions
  WHERE booked_at >= d_from AND booked_at < d_to AND NOT is_pending
$$;

-- The same with the monthly limits. budget_eur: the sum of the limits (above 0, category not archived);
-- limited_spent_eur: what was spent in those categories, so the amount to compare with it; unlimited_spent_eur: the
-- rest of the spending (no limit, archived or without a category). unvalued: rows in a currency without a rate, which
-- are in none of these amounts.
CREATE OR REPLACE FUNCTION api.budget_totals(d_from date, d_to date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH lim AS (
    SELECT id, monthly_budget FROM categories WHERE kind = 'expense' AND NOT is_archived AND monthly_budget > 0
  ), t AS MATERIALIZED (
    SELECT category_id, currency, flow, flow_eur FROM api.v_transactions
    WHERE booked_at >= d_from AND booked_at < d_to AND NOT is_pending AND flow <> 'transfer'
  ), s AS (
    SELECT coalesce(sum(flow_eur) FILTER (WHERE flow = 'income'), 0) AS income,
      coalesce(sum(flow_eur) FILTER (WHERE flow = 'expense'), 0) AS spent,
      coalesce(sum(flow_eur) FILTER (WHERE flow = 'expense' AND category_id IN (SELECT id FROM lim)), 0) AS limited
    FROM t
  )
  SELECT jsonb_build_object('income_eur', round(income, 2), 'expenses_eur', round(spent, 2),
    'budget_eur', (SELECT round(coalesce(sum(monthly_budget), 0), 2) FROM lim),
    'limited_spent_eur', round(limited, 2), 'unlimited_spent_eur', round(spent - limited, 2),
    'unvalued', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', 'transactions', 'name', NULL, 'currency', cur, 'count', n, 'reason', 'no_rate') ORDER BY n DESC, cur)
      FROM (SELECT upper(currency) AS cur, count(*) AS n FROM t WHERE flow_eur IS NULL GROUP BY 1) u), '[]'))
  FROM s
$$;

-- ===========================================================================
-- Dispatchers
-- ===========================================================================

-- Runs the rest of this transaction as user uid (NULL: no user). Row-level security filters on it.
CREATE OR REPLACE FUNCTION api.as_user(uid bigint) RETURNS void
LANGUAGE sql AS $$ SELECT set_config('app.user_id', coalesce(uid::text, ''), true); $$;

-- Row-level security does nothing for a superuser or a BYPASSRLS role: refuse to run as one.
CREATE OR REPLACE FUNCTION api.assert_isolated() RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    PERFORM api.fail('db_role_not_isolated');
  END IF;
END $$;

-- Start a call (dispatcher or job) for one finance user; a user's first call creates their starting data.
-- any_role: a call about the login itself (2FA), open to every signed-in role, with no finance data.
DROP FUNCTION IF EXISTS api.enter(bigint);
CREATE OR REPLACE FUNCTION api.enter(p_user bigint, any_role boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM api.assert_isolated();
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND (any_role OR role = 'owner')) THEN
    PERFORM api.fail('no_user');
  END IF;
  PERFORM api.as_user(p_user);
  IF NOT any_role AND NOT EXISTS (SELECT 1 FROM connections WHERE provider = 'manual') THEN
    PERFORM api.seed_user();
  END IF;
END $$;

-- The alerts every account starts with: a large single expense (300 €) and going over the whole monthly budget.
CREATE OR REPLACE FUNCTION api.default_alerts() RETURNS void
LANGUAGE sql AS $$
  INSERT INTO alert_rules (kind, threshold, note)
  SELECT v.* FROM (VALUES ('large_expense', 300, 'По подразбиране'), ('budget_exceeded', 100, 'Целият месечен бюджет')) v(kind, threshold, note)
  WHERE NOT EXISTS (SELECT 1 FROM alert_rules a WHERE a.kind = v.kind)
$$;

-- A new user's starting data: categories, default alerts, the manual connection with its two accounts.
-- Stored in Bulgarian and shown translated (src/lib/seed-names.ts).
CREATE OR REPLACE FUNCTION api.seed_user() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE conn_id bigint;
BEGIN
  IF api.uid() IS NULL THEN PERFORM api.fail('no_user'); END IF;
  INSERT INTO categories (name, kind, icon, sort_order) VALUES
    ('Храна и супермаркет',  'expense', 'shopping-cart', 10),
    ('Ресторанти и кафе',    'expense', 'utensils', 20),
    ('Транспорт и гориво',   'expense', 'car', 30),
    ('Жилище и наем',        'expense', 'home', 40),
    ('Сметки и комунални',   'expense', 'receipt', 50),
    ('Телефон и интернет',   'expense', 'smartphone', 60),
    ('Абонаменти',           'expense', 'repeat', 70),
    ('Здраве',               'expense', 'heart-pulse', 80),
    ('Пазаруване',           'expense', 'shopping-bag', 90),
    ('Развлечения',          'expense', 'popcorn', 100),
    ('Пътувания',            'expense', 'plane', 110),
    ('Образование',          'expense', 'graduation-cap', 120),
    ('Подаръци',             'expense', 'gift', 130),
    ('Такси и комисионни',   'expense', 'percent', 140),
    ('Други разходи',        'expense', 'circle-ellipsis', 190),
    ('Заплата',              'income', 'briefcase', 200),
    ('Допълнителен доход',   'income', 'plus-circle', 210),
    ('Лихви и дивиденти',    'income', 'trending-up', 220),
    ('Други приходи',        'income', 'circle-ellipsis', 290),
    ('Вътрешен превод',      'transfer', 'arrow-left-right', 300),
    ('Приятели и близки',    'transfer', 'users', 305),
    ('Инвестиции',           'transfer', 'line-chart', 310)
  ON CONFLICT (user_id, name) DO NOTHING;
  PERFORM api.default_alerts();
  INSERT INTO connections (provider, external_id, name) VALUES ('manual', 'manual', 'Ръчно въведени')
  ON CONFLICT (user_id, provider, external_id) DO UPDATE SET updated_at = now()
  RETURNING id INTO conn_id;
  INSERT INTO accounts (connection_id, external_id, name, kind, currency) VALUES
    (conn_id, 'assets', 'Ръчни активи', 'manual', 'EUR'),
    (conn_id, 'cash', 'Пари в брой', 'manual', 'EUR')
  ON CONFLICT (connection_id, external_id) DO NOTHING;
END $$;

-- The two-argument dispatchers ran without a user; dropped so a caller that sends none fails loudly.
DROP FUNCTION IF EXISTS api.finance(text, jsonb);
DROP FUNCTION IF EXISTS api.internal(text, jsonb);

CREATE OR REPLACE FUNCTION api.finance(p_method text, p_params jsonb, p_user bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE fn text; result jsonb;
BEGIN
  IF p_method IS NULL OR p_method !~ '^[a-z_]{1,40}\.[a-z_]{1,40}$' THEN
    PERFORM api.fail('invalid_method');
  END IF;
  fn := 'f_' || replace(p_method, '.', '__');
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_namespace n ON n.oid = pr.pronamespace
    WHERE n.nspname = 'api' AND pr.proname = fn
  ) THEN
    PERFORM api.fail('unknown_method:' || p_method);
  END IF;
  PERFORM api.enter(p_user);
  -- Input of the wrong shape (text where a number or date belongs, a value out of range, a reference to a
  -- row that isn't there…) is the caller's mistake: 400 invalid_input, not a 500
  -- (security audit, 04.11.2026). The real error goes to the database log only. The method's changes are rolled back.
  BEGIN
    EXECUTE format('SELECT api.%I($1)', fn) INTO result USING coalesce(p_params, '{}'::jsonb);
  EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
    RAISE LOG 'api.finance % input error % %', p_method, SQLSTATE, SQLERRM;
    PERFORM api.fail('invalid_input');
  END;
  RETURN result;
END $$;

-- "system.*" methods (api.i_system__*) run without a user, e.g. listing the users to sync;
-- "security.*" (2FA) runs for any signed-in role.
CREATE OR REPLACE FUNCTION api.internal(p_method text, p_params jsonb, p_user bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE fn text; result jsonb;
BEGIN
  IF p_method IS NULL OR p_method !~ '^[a-z_]{1,40}\.[a-z_]{1,40}$' THEN
    PERFORM api.fail('invalid_method');
  END IF;
  fn := 'i_' || replace(p_method, '.', '__');
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_namespace n ON n.oid = pr.pronamespace
    WHERE n.nspname = 'api' AND pr.proname = fn
  ) THEN
    PERFORM api.fail('unknown_method:' || p_method);
  END IF;
  IF p_method LIKE 'system.%' THEN
    PERFORM api.assert_isolated();
    PERFORM api.as_user(NULL);
  ELSE
    PERFORM api.enter(p_user, p_method LIKE 'security.%');
  END IF;
  EXECUTE format('SELECT api.%I($1)', fn) INTO result USING coalesce(p_params, '{}'::jsonb);
  RETURN result;
END $$;

-- ===========================================================================
-- dashboard.*
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_dashboard__overview(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  nw jsonb := api.net_worth_now();
  total numeric := (nw->>'total_eur')::numeric;
  past numeric;
  m_start date := date_trunc('month', current_date)::date;
  tot jsonb := api.budget_totals(m_start, (m_start + interval '1 month')::date);
BEGIN
  -- Only from a day about 30 days ago (the app isn't opened every day): an older one isn't a change over 30 days
  SELECT total_eur INTO past FROM net_worth_snapshots
  WHERE as_of BETWEEN current_date - 40 AND current_date - 30 ORDER BY as_of DESC LIMIT 1;

  RETURN jsonb_build_object(
    'net_worth', nw,
    'change_30d_eur', CASE WHEN past IS NULL THEN NULL ELSE round(total - past, 2) END,
    'change_30d_pct', CASE WHEN past IS NULL OR past = 0 THEN NULL ELSE round((total - past) / abs(past) * 100, 2) END,
    'history', coalesce((
      -- Past days from the stored snapshots; today's point is always the live figure.
      SELECT jsonb_agg(jsonb_build_object('date', d, 'total', t, 'cash', c, 'investments', i) ORDER BY d)
      FROM (
        SELECT as_of AS d, total_eur AS t, cash_eur AS c, investments_eur AS i FROM net_worth_snapshots
        WHERE as_of >= current_date - coalesce((p->>'days')::int, 365) AND as_of < current_date
        UNION ALL
        SELECT current_date, total, (nw->>'cash_eur')::numeric, (nw->>'investments_eur')::numeric
      ) h
    ), '[]'),
    'month', (tot - 'unvalued') || jsonb_build_object('period', to_char(m_start, 'YYYY-MM')),
    'unvalued', (nw->'unvalued') || (tot->'unvalued'),
    'upcoming_investments', coalesce((
      SELECT jsonb_agg(x ORDER BY x->>'due_date') FROM (
        SELECT jsonb_build_object(
          'id', ri.id, 'name', ri.name, 'platform', ri.platform, 'amount', api.recurring_amount(ri), 'currency', ri.currency,
          'quantity', ri.quantity,
          'due_date', make_date(extract(year FROM current_date)::int, extract(month FROM current_date)::int, ri.day_of_month),
          'done', EXISTS (SELECT 1 FROM recurring_investment_log l WHERE l.recurring_investment_id = ri.id AND l.period = api.current_period())
        ) AS x
        FROM recurring_investments ri WHERE ri.is_active
      ) s
    ), '[]'),
    'notifications_unread', (SELECT count(*) FROM notifications WHERE read_at IS NULL),
    'latest_notifications', coalesce((
      SELECT jsonb_agg(to_jsonb(n) ORDER BY n.created_at DESC) FROM (
        SELECT id, created_at, kind, title, body, link, read_at FROM notifications ORDER BY created_at DESC LIMIT 5
      ) n
    ), '[]'),
    'issues', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', id, 'provider', provider, 'name', name, 'status', status, 'last_error', last_error))
      FROM connections
      WHERE status IN ('error', 'expired')
    ), '[]'),
    'goals', api.goals_now(nw)->'items',
    'last_sync', (SELECT max(last_synced_at) FROM connections)
  );
END $$;

-- How many transfers between own accounts are suggested, and the newest one. The full search only when it can find any: more
-- than one currency, or the same amount out of one account and into another. Without nested loops, which take seconds
-- with many transactions imported since the last start (no statistics yet).
CREATE OR REPLACE FUNCTION api.transfers_waiting(OUT cnt int, OUT newest bigint)
LANGUAGE plpgsql STABLE SET enable_nestloop = off AS $$
BEGIN
  cnt := 0;
  IF (SELECT count(DISTINCT currency) FROM transactions WHERE booked_at >= current_date - 400) > 1
    OR EXISTS (SELECT 1 FROM transactions o JOIN transactions i ON i.amount = -o.amount AND i.currency = o.currency
               WHERE o.amount < 0 AND o.booked_at >= current_date - 400 AND i.booked_at >= current_date - 400 AND i.account_id <> o.account_id
                 AND o.transfer_peer_id IS NULL AND i.transfer_peer_id IS NULL AND NOT i.direction_unknown AND abs(i.booked_at - o.booked_at) <= 10) THEN
    SELECT count(*), max(out_id) INTO cnt, newest FROM api.transfer_candidates();
  END IF;
END $$;

-- What needs the owner's attention, most important first, at most 5: { items: [{ code, params, link }] }. One item per
-- code, which names the first and counts them all, with the page to sort it out. Facts, never advice.
CREATE OR REPLACE FUNCTION api.f_dashboard__attention(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  items jsonb := '[]';
  m_start date := date_trunc('month', current_date)::date;
  r record; u jsonb; tx jsonb; n int;
BEGIN
  -- Not a bank that only waits for the end of its daily limit (retry_after)
  SELECT count(*) AS cnt, (array_agg(name ORDER BY status DESC, updated_at DESC))[1] AS name, bool_or(status = 'expired') AS expired INTO r
  FROM connections WHERE status = 'expired' OR (status = 'error' AND coalesce(retry_after < now() - interval '1 day', true));
  IF r.cnt > 0 THEN
    items := items || jsonb_build_object('code', 'connection_broken', 'link', '/connections',
      'params', jsonb_build_object('count', r.cnt, 'name', r.name, 'expired', r.expired));
  END IF;

  SELECT count(*) AS cnt, (array_agg(name ORDER BY consent_expires_at))[1] AS name, min(consent_expires_at)::date AS d INTO r
  FROM connections WHERE status = 'active' AND consent_expires_at::date <= current_date + 14;
  IF r.cnt > 0 THEN
    items := items || jsonb_build_object('code', 'consent_ending', 'link', '/connections',
      'params', jsonb_build_object('count', r.cnt, 'name', r.name, 'date', r.d, 'days', greatest(r.d - current_date, 0)));
  END IF;

  -- Payments whose bank doesn't say whether the money came in or went out
  n := (SELECT count(*) FROM transactions WHERE direction_unknown);
  IF n > 0 THEN
    items := items || jsonb_build_object('code', 'direction_unknown', 'link', '/accounts', 'params', jsonb_build_object('count', n));
  END IF;

  -- An imported account that is also connected: its money counts twice. The account list decides (same_as); it is only
  -- asked when an imported and a connected account share the end of their IBAN.
  IF EXISTS (SELECT 1 FROM accounts i JOIN connections ci ON ci.id = i.connection_id AND ci.provider = 'import'
             JOIN accounts a ON a.iban = i.iban AND a.currency = i.currency
             JOIN connections ca ON ca.id = a.connection_id AND ca.provider NOT IN ('import', 'manual')) THEN
    SELECT count(*) AS cnt, min(a->>'name') AS name INTO r
    FROM jsonb_array_elements(api.f_accounts__list('{}')->'items') a WHERE a->>'same_as' IS NOT NULL;
    IF r.cnt > 0 THEN
      items := items || jsonb_build_object('code', 'same_account', 'link', '/accounts', 'params', jsonb_build_object('count', r.cnt, 'name', r.name));
    END IF;
  END IF;

  -- This month's limits and payments without a rate, and payments without a category since last month
  WITH t AS MATERIALIZED (
    SELECT booked_at, category_id, currency, flow, flow_eur FROM api.v_transactions
    WHERE booked_at >= (m_start - interval '1 month')::date AND booked_at < (m_start + interval '1 month')::date
      AND NOT is_pending AND flow IS DISTINCT FROM 'transfer'
  )
  SELECT jsonb_build_object(
    'unvalued', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', 'transactions', 'name', NULL, 'currency', cur, 'reason', 'no_rate') ORDER BY cur)
      FROM (SELECT DISTINCT upper(currency) AS cur FROM t WHERE booked_at >= m_start AND flow IS NOT NULL AND flow_eur IS NULL) x), '[]'),
    'over', (SELECT jsonb_agg(jsonb_build_object('name', name, 'spent_eur', spent, 'budget_eur', lim, 'over_eur', spent - lim) ORDER BY spent - lim DESC)
      FROM (SELECT c.name, c.monthly_budget AS lim, round(sum(t.flow_eur), 2) AS spent FROM t JOIN categories c ON c.id = t.category_id
            WHERE t.booked_at >= m_start AND c.kind = 'expense' AND NOT c.is_archived AND c.monthly_budget > 0
            GROUP BY c.id HAVING round(sum(t.flow_eur), 2) > c.monthly_budget) x),
    'uncategorized', (SELECT jsonb_build_object('count', count(*), 'month', to_char(max(booked_at), 'YYYY-MM')) FROM t WHERE category_id IS NULL)
  ) INTO tx;

  u := (api.net_worth_now()->'unvalued') || (tx->'unvalued');
  IF jsonb_array_length(u) > 0 THEN
    items := items || jsonb_build_object('code', 'unvalued', 'params', (u->0) || jsonb_build_object('count', jsonb_array_length(u)),
      'link', CASE u->0->>'kind' WHEN 'account' THEN '/accounts' WHEN 'position' THEN '/portfolio' ELSE '/budget' END);
  END IF;

  n := (SELECT cnt FROM api.transfers_waiting());
  IF n > 0 THEN
    items := items || jsonb_build_object('code', 'transfers_suggested', 'link', '/accounts', 'params', jsonb_build_object('count', n));
  END IF;
  IF jsonb_typeof(tx->'over') = 'array' THEN
    items := items || jsonb_build_object('code', 'budget_over', 'link', '/budget',
      'params', (tx->'over'->0) || jsonb_build_object('count', jsonb_array_length(tx->'over')));
  END IF;
  IF (tx->'uncategorized'->>'count')::int > 0 THEN
    items := items || jsonb_build_object('code', 'uncategorized', 'link', '/budget', 'params', tx->'uncategorized');
  END IF;
  RETURN jsonb_build_object('items', jsonb_path_query_array(items, '$[0 to 4]'));
END $$;

-- ===========================================================================
-- connections.* / accounts.*
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_connections__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(x ORDER BY x->>'provider', x->>'name'), '[]'))
  FROM (
    SELECT to_jsonb(c) || jsonb_build_object(
      'accounts', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'kind', a.kind, 'currency', a.currency,
          'iban', a.iban, 'is_hidden', a.is_hidden, 'balance', b.amount, 'balance_currency', b.currency, 'balance_as_of', b.as_of) ORDER BY a.name)
        FROM accounts a LEFT JOIN api.v_balances b ON b.account_id = a.id WHERE a.connection_id = c.id
      ), '[]')
    ) AS x
    FROM connections c
  ) s
$$;

-- The known balance an account counts from: the newest day, and on one day the one that came last, among the
-- balance the owner typed in and the closing balances of the statements imported after it. So an older statement
-- never replaces a newer balance, and what the owner typed replaces everything known before.
-- typed / day_end: typed in, and for a day that was over (accounts.anchor_day_end).
DROP FUNCTION IF EXISTS api.anchor(bigint);
CREATE FUNCTION api.anchor(p_acc bigint, OUT amount numeric, OUT day date, OUT seq bigint, OUT typed boolean, OUT day_end boolean)
LANGUAGE sql STABLE AS $$
  SELECT x.amount, x.day, x.seq, x.typed, x.day_end FROM (
    SELECT a.anchor_amount AS amount, a.anchor_date AS day, coalesce(a.anchor_seq, 0) AS seq, true AS typed, a.anchor_day_end AS day_end FROM accounts a
    WHERE a.id = p_acc AND a.anchor_date IS NOT NULL AND a.anchor_amount IS NOT NULL
    UNION ALL
    SELECT f.closing_amount, f.closing_date, f.closing_seq, false, false FROM accounts a JOIN imported_files f ON f.account_id = a.id
    WHERE a.id = p_acc AND f.closing_seq > coalesce(a.anchor_seq, 0)
  ) x ORDER BY x.day DESC, x.seq DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION api.f_accounts__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(x ORDER BY x->>'platform', x->>'name'), '[]'))
  FROM (
    SELECT jsonb_build_object(
      'id', a.id, 'name', a.name, 'kind', a.kind, 'currency', a.currency, 'iban', a.iban,
      'is_hidden', a.is_hidden, 'low_balance_threshold', a.low_balance_threshold,
      'anchor_amount', k.amount, 'anchor_date', k.day,
      'balance_editable', a.kind = 'manual' OR (c.provider = 'import' AND a.kind IN ('bank', 'credit_card')),
      'provider', c.provider, 'platform', c.name, 'connection_id', c.id, 'connection_status', c.status,
      -- The connected account an imported one also is (same IBAN and currency): both count until they are merged.
      'same_as', CASE WHEN c.provider = 'import' AND NOT a.is_hidden THEN (
        SELECT min(a2.id) FROM accounts a2 JOIN connections c2 ON c2.id = a2.connection_id
        WHERE c2.provider = 'enable_banking' AND c2.status <> 'revoked' AND NOT a2.is_hidden AND a2.iban = a.iban AND a2.currency = a.currency) END,
      'balance', b.amount, 'balance_currency', b.currency, 'balance_as_of', b.as_of,
      'balance_eur', round(api.to_eur(b.amount, b.currency), 2),
      'history', coalesce((
        SELECT jsonb_agg(jsonb_build_object('date', s.as_of, 'amount', s.amount) ORDER BY s.as_of)
        FROM balance_snapshots s WHERE s.account_id = a.id AND s.as_of >= current_date - 90
      ), '[]')
    ) AS x
    FROM accounts a
    JOIN connections c ON c.id = a.connection_id
    LEFT JOIN api.v_balances b ON b.account_id = a.id
    CROSS JOIN LATERAL api.anchor(a.id) k
    -- Cash accounts only: banks, the manual cash account, and brokers/exchanges that report cash.
    WHERE c.status <> 'revoked' AND (a.kind IN ('bank', 'credit_card') OR (a.kind = 'manual' AND a.external_id = 'cash') OR b.amount IS NOT NULL)
  ) s
$$;

-- Merge an imported account into another one, or into the connected account it also is (accounts.list same_as), of the
-- same currency (27.11.2026): { from_id, into_id }. Its transactions move over. A payment both have stays once: one to
-- one, the same amount within 3 days, the nearest day and the likest text first. Different days only count where the
-- other account covers one of them (its statements, or the bank's list), so statements that follow each other lose nothing. The row that stays keeps the user's work
-- on either (api.hand_over). Where the bank didn't say whether a payment is money in or out, the statement does.
-- Imported files, alerts and the newer known balance move too (a connected account keeps
-- the bank's); then the emptied account goes, and its bank (connection) when no account is left. → { moved, duplicates }.
CREATE OR REPLACE FUNCTION api.f_accounts__merge(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  src accounts; dst accounts;
  ks record; kd record; m record;
  gone bigint[] := '{}'; stays bigint[] := '{}'; turned bigint[];
  moved int; dups int; connected boolean;
BEGIN
  SELECT a.* INTO src FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE a.id = api.req_num(p, 'from_id')::bigint AND c.provider = 'import' AND a.kind IN ('bank', 'credit_card') FOR UPDATE OF a;
  SELECT a.* INTO dst FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE a.id = api.req_num(p, 'into_id')::bigint AND a.kind IN ('bank', 'credit_card')
    AND (c.provider = 'import' OR (c.provider = 'enable_banking' AND c.status <> 'revoked')) FOR UPDATE OF a;
  IF src.id IS NULL OR dst.id IS NULL THEN PERFORM api.fail('import_account_only'); END IF;
  IF src.id = dst.id THEN PERFORM api.fail('merge_same_account'); END IF;
  IF src.currency <> dst.currency THEN PERFORM api.fail('merge_currency_mismatch'); END IF;

  SELECT c.provider = 'enable_banking' INTO connected FROM connections c WHERE c.id = dst.connection_id;

  FOR m IN
    WITH t AS MATERIALIZED (SELECT x.id, x.account_id, x.currency, x.direction_unknown AS unsure, v.*, b.descr, b.cp, b.synced FROM transactions x
      CROSS JOIN LATERAL api.bank_side(x) b CROSS JOIN LATERAL api.faces(x) v WHERE x.account_id IN (src.id, dst.id)),
    cover AS (SELECT account_id AS acc, period_from AS lo, period_to AS hi FROM imported_files WHERE account_id IN (src.id, dst.id) AND period_from IS NOT NULL
      UNION ALL SELECT dst.id, min(day), max(day) FROM t WHERE connected AND account_id = dst.id AND synced AND guess = 0)
    SELECT s.id, d.id AS twin FROM t s JOIN t d ON d.amount = s.amount AND d.currency = s.currency AND abs(d.day - s.day) <= 3
    WHERE s.account_id = src.id AND d.account_id = dst.id
      AND (d.day = s.day OR EXISTS (SELECT 1 FROM cover c WHERE (c.acc = src.id AND d.day BETWEEN c.lo AND c.hi) OR (c.acc = dst.id AND s.day BETWEEN c.lo AND c.hi)))
    ORDER BY abs(d.day - s.day), s.guess + d.guess, d.unsure, api.norm_text(s.descr) = api.norm_text(d.descr) DESC,
      api.similar_text(concat_ws(' ', s.descr, s.cp), concat_ws(' ', d.descr, d.cp)) DESC, s.id, d.id
  LOOP
    CONTINUE WHEN m.id = ANY(gone) OR m.twin = ANY(stays);
    gone := gone || m.id; stays := stays || m.twin;
  END LOOP;
  WITH told AS (
    UPDATE transactions d SET amount = CASE WHEN s.amount < 0 THEN -abs(d.amount) ELSE abs(d.amount) END, direction_unknown = false
    FROM unnest(gone, stays) AS u(s_id, d_id) JOIN transactions s ON s.id = u.s_id
    WHERE d.id = u.d_id AND d.direction_unknown AND NOT s.direction_unknown RETURNING d.id, d.amount)
  SELECT array_agg(id) INTO turned FROM told WHERE amount < 0;
  IF turned IS NOT NULL THEN PERFORM api.sign_changed(turned); END IF;
  FOR k IN 1..cardinality(gone) LOOP PERFORM api.hand_over(gone[k], stays[k]); END LOOP;
  dups := api.drop_transactions(gone);
  UPDATE transactions SET account_id = dst.id, external_id = 'merged-' || id WHERE account_id = src.id;
  GET DIAGNOSTICS moved = ROW_COUNT;

  -- The newer of the two known balances counts from now on; closing balances the owner typed over are dropped.
  SELECT * INTO ks FROM api.anchor(src.id);
  SELECT * INTO kd FROM api.anchor(dst.id);
  UPDATE imported_files f SET closing_amount = NULL, closing_date = NULL, closing_seq = NULL
  FROM accounts a WHERE a.id = f.account_id AND a.id IN (src.id, dst.id) AND f.closing_seq < a.anchor_seq;
  UPDATE imported_files SET account_id = dst.id WHERE account_id = src.id;
  IF connected THEN
    UPDATE imported_files SET closing_amount = NULL, closing_date = NULL, closing_seq = NULL WHERE account_id = dst.id;
  ELSIF ks.day IS NOT NULL AND (kd.day IS NULL OR (ks.day, ks.seq) > (kd.day, kd.seq))
     AND (SELECT k.seq FROM api.anchor(dst.id) k) IS DISTINCT FROM ks.seq THEN
    UPDATE accounts SET anchor_amount = ks.amount, anchor_date = ks.day, anchor_seq = ks.seq, anchor_day_end = ks.day_end WHERE id = dst.id;
  END IF;
  UPDATE alert_rules SET account_id = dst.id WHERE account_id = src.id;
  UPDATE holdings SET account_id = dst.id WHERE account_id = src.id;
  UPDATE investment_income SET account_id = dst.id WHERE account_id = src.id;
  IF dst.iban IS NULL AND src.iban IS NOT NULL THEN
    UPDATE accounts SET iban = NULL WHERE id = src.id;
    UPDATE accounts SET iban = src.iban WHERE id = dst.id;
  END IF;
  DELETE FROM accounts WHERE id = src.id;
  DELETE FROM connections c WHERE c.id = src.connection_id AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.connection_id = c.id);
  UPDATE accounts SET updated_at = now(), low_balance_threshold = coalesce(low_balance_threshold, src.low_balance_threshold) WHERE id = dst.id;
  PERFORM api.roll_balance(dst.id);
  RETURN jsonb_build_object('ok', true, 'moved', moved, 'duplicates', dups, 'account_id', dst.id);
END $$;

-- A bank account or card added by hand: { name, kind: bank|credit_card, bank?, currency, balance?, balance_date?, iban? }
-- → { id }. It is an imported account without a file: transactions can be typed in and statements imported later.
-- A card's balance is what is owed, whatever its sign, and is stored negative.
CREATE OR REPLACE FUNCTION api.f_accounts__add(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  newest bigint := (SELECT max(id) FROM accounts);
  bal numeric := api.opt_num(p, 'balance');
  acc_id bigint;
BEGIN
  acc_id := api.new_import_account(p || jsonb_build_object('bank', coalesce(api.opt_text(p, 'bank', 60), left(api.req_text(p, 'name', 80), 60))));
  IF acc_id <= newest THEN PERFORM api.fail('account_exists'); END IF;
  UPDATE accounts SET external_id = 'own-' || gen_random_uuid() WHERE id = acc_id; -- api.drop_empty_import_account leaves it
  IF bal IS NOT NULL THEN
    PERFORM api.f_accounts__set_balance(jsonb_build_object('id', acc_id, 'as_of', p->>'balance_date',
      'amount', CASE WHEN p->>'kind' = 'credit_card' THEN -abs(bal) ELSE bal END));
  END IF;
  RETURN jsonb_build_object('id', acc_id);
END $$;

-- kind: a bank account can be marked as a credit card and back (26.11.2026); nothing else changes kind. A card's
-- balance is what is owed, kept negative, so an imported or hand-added account whose known balance is above zero needs
-- owed: true turns it into a debt, false leaves it (the card is overpaid), missing: owed_missing.
CREATE OR REPLACE FUNCTION api.f_accounts__update(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r accounts; k record;
BEGIN
  IF p ? 'kind' AND (coalesce(p->>'kind', '') NOT IN ('bank', 'credit_card')
     OR NOT EXISTS (SELECT 1 FROM accounts WHERE id = (p->>'id')::bigint AND kind IN ('bank', 'credit_card'))) THEN
    PERFORM api.fail('invalid_account_kind');
  END IF;
  IF p->>'kind' = 'credit_card' THEN
    SELECT a.id, a.kind, x.amount, x.day INTO k FROM accounts a JOIN connections c ON c.id = a.connection_id CROSS JOIN LATERAL api.anchor(a.id) x
    WHERE a.id = (p->>'id')::bigint AND c.provider = 'import' AND x.amount > 0;
    IF k.kind = 'bank' AND nullif(p->>'owed', '') IS NULL THEN PERFORM api.fail('owed_missing'); END IF;
    IF k.id IS NOT NULL AND (p->>'owed')::boolean THEN
      UPDATE accounts SET anchor_amount = -anchor_amount WHERE id = k.id AND anchor_amount > 0;
      UPDATE imported_files SET closing_amount = -closing_amount WHERE account_id = k.id AND closing_amount > 0;
      UPDATE balance_snapshots SET amount = CASE WHEN as_of >= k.day THEN amount - 2 * k.amount ELSE -abs(amount) END WHERE account_id = k.id;
      PERFORM api.roll_balance(k.id);
    END IF;
  END IF;
  UPDATE accounts SET
    kind = CASE WHEN p ? 'kind' THEN p->>'kind' ELSE kind END,
    name = coalesce(api.opt_text(p, 'name', 100), name),
    is_hidden = coalesce((p->>'is_hidden')::boolean, is_hidden),
    low_balance_threshold = CASE WHEN p ? 'low_balance_threshold' THEN api.check_amount(api.opt_num(p, 'low_balance_threshold'), true) ELSE low_balance_threshold END,
    updated_at = now()
  WHERE id = (p->>'id')::bigint
  RETURNING * INTO r;
  IF r.id IS NULL THEN PERFORM api.fail('account_not_found'); END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

DROP FUNCTION IF EXISTS api.f_accounts__to_euro(jsonb);

-- The balance of a cash, hand-added or imported account follows its transactions from the known balance (the
-- anchor): anchor + everything booked after that day, or on that day but added later, in the account's currency.
-- A typed balance has that day's payments in it whenever their statement comes: on that day only what is typed in
-- after it counts, and nothing when the day was over. NULL when no balance is known.
CREATE OR REPLACE FUNCTION api.counted_balance(p_acc bigint) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT k.amount + coalesce((
    SELECT sum(api.to_currency(x.amount, x.currency, a.currency)) FROM (
      SELECT t.currency, sum(t.amount) AS amount FROM transactions t
      WHERE t.account_id = a.id AND NOT t.is_pending AND (t.booked_at > k.day
        OR (t.booked_at = k.day AND t.id > k.seq AND NOT k.day_end AND (NOT k.typed OR t.external_id LIKE 'manual-%')))
      GROUP BY t.currency) x), 0)
  FROM accounts a CROSS JOIN LATERAL api.anchor(a.id) k WHERE a.id = p_acc
$$;

-- Written as today's snapshot after every import, new, changed or deleted transaction and new anchor.
CREATE OR REPLACE FUNCTION api.roll_balance(p_acc bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE a accounts; b numeric := api.counted_balance(p_acc);
BEGIN
  SELECT a2.* INTO a FROM accounts a2 JOIN connections c ON c.id = a2.connection_id WHERE a2.id = p_acc AND c.provider IN ('manual', 'import');
  IF a.id IS NULL OR b IS NULL THEN RETURN; END IF;
  -- A balance dated tomorrow comes from when days were counted in UTC; it would hide today's.
  DELETE FROM balance_snapshots WHERE account_id = a.id AND as_of > current_date;
  INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES (a.id, current_date, b, a.currency)
  ON CONFLICT (account_id, as_of) DO UPDATE SET amount = EXCLUDED.amount, currency = EXCLUDED.currency;
END $$;

-- An older version ran on this data since the last start (openDb in server/db.ts). Its syncs stored payments again under
-- ids of its own, so the next sync reads all the bank has and sorts them out (api.store_bank_rows). Its cash balance
-- didn't follow the payments, and where it deleted everything, the balance they count from goes too.
CREATE OR REPLACE FUNCTION api.after_older_version() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE accounts SET sync_version = 0;
  UPDATE accounts a SET anchor_amount = NULL, anchor_date = NULL, anchor_seq = NULL
  WHERE a.anchor_date IS NOT NULL AND NOT EXISTS (SELECT 1 FROM balance_snapshots s WHERE s.account_id = a.id);
  PERFORM api.roll_balance(a.id) FROM accounts a;
END $$;

-- Set the balance of a manual account ("Пари в брой" or another manual one), or of an imported bank or
-- credit card account: { id, amount, as_of? } (a card: minus what is owed; as_of: the day it was so, default
-- today). The balance then follows the transactions from there.
CREATE OR REPLACE FUNCTION api.f_accounts__set_balance(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE acc accounts; prov text; d date := coalesce(api.opt_date(p, 'as_of'), current_date);
BEGIN
  SELECT * INTO acc FROM accounts WHERE id = (p->>'id')::bigint;
  SELECT provider INTO prov FROM connections WHERE id = acc.connection_id;
  IF acc.id IS NULL OR NOT (acc.kind = 'manual' OR (prov = 'import' AND acc.kind IN ('bank', 'credit_card'))) THEN
    PERFORM api.fail('manual_accounts_only');
  END IF;
  IF d > current_date THEN PERFORM api.fail('invalid_date'); END IF;
  UPDATE accounts SET anchor_amount = api.check_amount(api.req_num(p, 'amount'), true), anchor_date = d,
    anchor_seq = nextval('transactions_id_seq'), anchor_day_end = d < current_date, updated_at = now() WHERE id = acc.id;
  PERFORM api.roll_balance(acc.id);
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- transactions.* / categories.* / rules.*
-- ===========================================================================

-- A typed search as the middle of a LIKE pattern, with %, _ and \ as plain characters; NULL when empty.
CREATE OR REPLACE FUNCTION api.like_text(v text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(nullif(btrim(coalesce(v, '')), ''), '([\\%_])', '\\\1', 'g')
$$;

-- The direction filter of transactions.list and recategorize. in and out follow the totals, so a refund goes with the
-- spending; a transfer goes by its sign. unknown: the bank didn't say which it is.
CREATE OR REPLACE FUNCTION api.in_direction(dir text, flow text, amount numeric, is_unknown boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT dir IS NULL OR CASE dir WHEN 'in' THEN flow = 'income' OR (flow = 'transfer' AND amount > 0)
    WHEN 'out' THEN flow = 'expense' OR (flow = 'transfer' AND amount < 0) WHEN 'unknown' THEN is_unknown ELSE false END
$$;

-- in_eur / out_eur: income and spending as everywhere (v_transactions.flow): a refund is less spending,
-- transfers and pending rows count nowhere.
CREATE OR REPLACE FUNCTION api.f_transactions__list(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  d_from date := coalesce(nullif(p->>'from', '')::date, current_date - 29); -- 30 days with today, as in dashboard.cashflow
  d_to date := coalesce(nullif(p->>'to', '')::date, current_date);
  lim int := least(greatest(coalesce((p->>'limit')::int, 100), 1), 500);
  off int := greatest(coalesce((p->>'offset')::int, 0), 0);
  q text := api.like_text(p->>'q');
  cat text := nullif(p->>'category_id', '');
  acc bigint := nullif(p->>'account_id', '')::bigint;
  dir text := nullif(p->>'direction', '');
  res jsonb;
BEGIN
  WITH f AS (
    SELECT * FROM api.v_transactions t
    WHERE t.booked_at BETWEEN d_from AND d_to
      AND (acc IS NULL OR t.account_id = acc)
      AND (cat IS NULL OR (cat = 'none' AND t.category_id IS NULL AND NOT t.is_pending) OR (cat <> 'none' AND t.category_id = cat::bigint))
      AND (q IS NULL OR t.description ILIKE '%' || q || '%' OR t.counterparty ILIKE '%' || q || '%' OR t.note ILIKE '%' || q || '%')
      AND api.in_direction(dir, t.flow, t.amount, t.direction_unknown)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM f),
    'in_eur', (SELECT round(coalesce(sum(flow_eur) FILTER (WHERE flow = 'income' AND NOT is_pending), 0), 2) FROM f),
    'out_eur', (SELECT round(coalesce(sum(flow_eur) FILTER (WHERE flow = 'expense' AND NOT is_pending), 0), 2) FROM f),
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'account_id', account_id, 'account_name', account_name, 'platform', platform, 'provider', provider,
        'booked_at', booked_at, 'amount', amount, 'currency', currency, 'amount_eur', amount_eur,
        'description', description, 'counterparty', counterparty, 'category_id', category_id,
        'category_name', category_name, 'category_kind', category_kind, 'category_source', category_source,
        'is_pending', is_pending, 'note', note, 'edited', edited, 'direction_unknown', direction_unknown, 'transfer_peer_id', transfer_peer_id,
        'transfer_account_name', (SELECT pa.name FROM transactions pt JOIN accounts pa ON pa.id = pt.account_id WHERE pt.id = pg.transfer_peer_id))
        ORDER BY booked_at DESC, id DESC)
      FROM (SELECT * FROM f ORDER BY booked_at DESC, id DESC LIMIT lim OFFSET off) pg
    ), '[]')
  ) INTO res;
  RETURN res;
END $$;

-- Re-categorise one transaction; optionally remember a rule and apply it to past ones.
CREATE OR REPLACE FUNCTION api.f_transactions__set_category(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t transactions;
  cat_id bigint := nullif(p->>'category_id', '')::bigint;
  v_pattern text;
  applied int := 0;
BEGIN
  PERFORM api.check_category(cat_id);
  UPDATE transactions SET category_id = cat_id, category_source = CASE WHEN cat_id IS NULL THEN NULL ELSE 'user' END,
    note = CASE WHEN p ? 'note' THEN api.opt_text(p, 'note', 500) ELSE note END
  WHERE id = (p->>'id')::bigint RETURNING * INTO t;
  IF t.id IS NULL THEN PERFORM api.fail('transaction_not_found'); END IF;
  -- A linked transfer put into an income or expense category is no transfer any more: its other side goes
  -- back to the rules and the AI.
  IF t.transfer_peer_id IS NOT NULL AND coalesce((SELECT kind FROM categories WHERE id = cat_id), '') <> 'transfer' THEN
    UPDATE transactions SET transfer_peer_id = NULL, category_id = NULL, category_source = NULL WHERE id = t.transfer_peer_id;
    UPDATE transactions SET transfer_peer_id = NULL WHERE id = t.id;
  END IF;

  IF coalesce((p->>'create_rule')::boolean, false) AND cat_id IS NOT NULL THEN
    v_pattern := api.norm_text(coalesce(api.opt_text(p, 'pattern', 100), api.rule_key(t.counterparty, t.description)));
    IF v_pattern IS NULL OR length(v_pattern) < 3 THEN PERFORM api.fail('pattern_too_short'); END IF;
    -- At most 300 rules per user: every rule is matched against every uncategorised transaction.
    IF NOT EXISTS (SELECT 1 FROM category_rules WHERE pattern = v_pattern) AND (SELECT count(*) FROM category_rules) >= 300 THEN
      PERFORM api.fail('too_many_rules');
    END IF;
    INSERT INTO category_rules (pattern, category_id) VALUES (v_pattern, cat_id)
    ON CONFLICT (user_id, pattern) DO UPDATE SET category_id = EXCLUDED.category_id;
    UPDATE transactions SET category_id = cat_id, category_source = 'rule'
    WHERE coalesce(category_source, 'ai') <> 'user'
      AND api.norm_text(coalesce(counterparty, '') || ' ' || coalesce(description, '')) LIKE '%' || v_pattern || '%';
    GET DIAGNOSTICS applied = ROW_COUNT;
  END IF;
  RETURN jsonb_build_object('ok', true, 'applied_to', applied);
END $$;

-- Manual transaction (cash spend, something the bank doesn't show), into cash or an account that was imported or added
-- by hand; a connected account gets its transactions from the bank. amount < 0 = expense.
CREATE OR REPLACE FUNCTION api.f_transactions__add(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  acc accounts;
  r transactions;
BEGIN
  PERFORM api.check_category(nullif(p->>'category_id', '')::bigint);
  IF nullif(p->>'account_id', '') IS NULL THEN
    SELECT a.* INTO acc FROM accounts a JOIN connections c ON c.id = a.connection_id
    WHERE c.provider = 'manual' AND a.external_id = 'cash';
  ELSE
    SELECT * INTO acc FROM accounts WHERE id = (p->>'account_id')::bigint;
  END IF;
  IF acc.id IS NULL THEN PERFORM api.fail('account_not_found'); END IF;
  IF NOT EXISTS (SELECT 1 FROM connections c WHERE c.id = acc.connection_id
      AND ((c.provider = 'manual' AND acc.kind = 'manual') OR (c.provider = 'import' AND acc.kind IN ('bank', 'credit_card')))) THEN
    PERFORM api.fail('manual_tx_manual_accounts');
  END IF;
  PERFORM api.check_transaction_room(1);

  INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, category_id, category_source, note)
  VALUES (acc.id, 'manual-' || gen_random_uuid(), coalesce(api.opt_date(p, 'booked_at'), current_date),
    api.check_amount(api.req_num(p, 'amount'), true), api.currency(p, 'currency', acc.currency), api.req_text(p, 'description', 300),
    api.opt_text(p, 'counterparty', 200), nullif(p->>'category_id', '')::bigint,
    CASE WHEN nullif(p->>'category_id', '') IS NULL THEN NULL ELSE 'user' END, api.opt_text(p, 'note', 500))
  RETURNING * INTO r;
  PERFORM api.roll_balance(acc.id);
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- Changes a transaction of any account: { id, booked_at?, amount?, description?, counterparty?, note?, category_id? }
-- → { item }. What the user changes on a bank's or a statement's row is listed in edited, with the original in
-- bank_values: a sync leaves it alone and still finds the payment. The amount also answers "is this money in or out?"
-- (direction_unknown); bank_values then keep { direction_unknown: true } next to the bank's amount, which has no side.
-- A new day or amount ends a linked transfer, which can be linked again if it still is one.
CREATE OR REPLACE FUNCTION api.f_transactions__update(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE o transactions; r transactions; bank jsonb; no_side boolean;
BEGIN
  SELECT * INTO o FROM transactions WHERE id = api.req_num(p, 'id')::bigint FOR UPDATE;
  IF o.id IS NULL THEN PERFORM api.fail('transaction_not_found'); END IF;
  r := o;
  IF p ? 'booked_at' THEN
    r.booked_at := api.opt_date(p, 'booked_at');
    IF r.booked_at IS NULL THEN PERFORM api.fail('invalid_date'); END IF;
  END IF;
  IF p ? 'amount' THEN r.amount := round(api.check_amount(api.req_num(p, 'amount'), true), 4); END IF;
  IF p ? 'description' THEN r.description := api.opt_text(p, 'description', 500); END IF;
  IF p ? 'counterparty' THEN r.counterparty := api.opt_text(p, 'counterparty', 200); END IF;
  IF p ? 'note' THEN r.note := api.opt_text(p, 'note', 500); END IF;
  IF o.external_id NOT LIKE 'manual-%' THEN -- typed in by hand: nothing to go back to
    SELECT jsonb_build_object('booked_at', b.day, 'amount', b.amount, 'description', b.descr, 'counterparty', b.cp) INTO bank FROM api.bank_side(o) b;
    no_side := o.direction_unknown OR coalesce(o.bank_values ? 'direction_unknown', false);
    r.edited := ARRAY(SELECT k FROM jsonb_object_keys(bank) k
      WHERE CASE WHEN p ? k THEN to_jsonb(r)->k <> bank->k OR (k = 'amount' AND no_side) ELSE k = ANY(o.edited) END);
    r.bank_values := (SELECT jsonb_object_agg(k, bank->k) FROM unnest(r.edited) k)
      || CASE WHEN no_side AND 'amount' = ANY(r.edited) THEN '{"direction_unknown": true}' ELSE '{}' END::jsonb;
  END IF;
  UPDATE transactions SET booked_at = r.booked_at, amount = r.amount, description = r.description, counterparty = r.counterparty, note = r.note,
    edited = r.edited, bank_values = r.bank_values, direction_unknown = o.direction_unknown AND NOT p ? 'amount' WHERE id = o.id;
  IF r.amount * o.amount < 0 THEN
    PERFORM api.sign_changed(ARRAY[o.id]);
  ELSIF o.transfer_peer_id IS NOT NULL AND (r.amount, r.booked_at) IS DISTINCT FROM (o.amount, o.booked_at) THEN
    UPDATE transactions SET transfer_peer_id = NULL, category_id = NULL, category_source = NULL WHERE id IN (o.id, o.transfer_peer_id);
    PERFORM api.apply_category_rules(ARRAY[o.id, o.transfer_peer_id]);
  END IF;
  IF p ? 'category_id' THEN PERFORM api.f_transactions__set_category(jsonb_build_object('id', o.id, 'category_id', p->'category_id')); END IF;
  PERFORM api.costs_follow(ARRAY[o.id]);
  PERFORM api.roll_balance(o.account_id);
  RETURN jsonb_build_object('item', (SELECT to_jsonb(t) FROM transactions t WHERE t.id = o.id));
END $$;

-- Deletes transactions of any account: { ids } or { id } → { ok, deleted }. A bank's row leaves a mark (no text, only
-- its hash), so the next sync doesn't bring it back.
CREATE OR REPLACE FUNCTION api.f_transactions__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE ids bigint[]; accs bigint[]; acc bigint; n int;
BEGIN
  SELECT array_agg(t.id), array_agg(DISTINCT t.account_id) INTO ids, accs FROM transactions t
  WHERE t.id IN (SELECT x::bigint FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'ids') = 'array' THEN p->'ids' ELSE jsonb_build_array(p->'id') END) x);
  IF ids IS NULL THEN PERFORM api.fail('transaction_not_found'); END IF;
  INSERT INTO deleted_transactions (account_id, external_id, booked_at, amount, currency, txt)
  SELECT t.account_id, t.external_id, b.day, b.amount, t.currency, md5(api.row_text(b.descr, b.cp))
  FROM transactions t CROSS JOIN LATERAL api.bank_side(t) b JOIN accounts a ON a.id = t.account_id JOIN connections c ON c.id = a.connection_id
  WHERE t.id = ANY(ids) AND c.provider NOT IN ('manual', 'import');
  n := api.drop_transactions(ids);
  FOREACH acc IN ARRAY accs LOOP PERFORM api.roll_balance(acc); END LOOP;
  RETURN jsonb_build_object('ok', true, 'deleted', n);
END $$;

-- Find or create the account for an imported platform ("Revolut", "Tavex"...).
-- Imported bank accounts and cards, and imported platforms (each platform's positions account), for the plan
-- limits bank_accounts / platforms. Manual accounts (cash…) don't count.
CREATE OR REPLACE FUNCTION api.count_bank_accounts() RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE c.provider = 'import' AND a.kind IN ('bank', 'credit_card')
$$;
CREATE OR REPLACE FUNCTION api.count_platforms() RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT count(DISTINCT a.connection_id) FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE c.provider = 'import' AND a.kind IN ('broker', 'exchange')
$$;

CREATE OR REPLACE FUNCTION api.import_account(platform text, acc_external text, acc_name text, acc_kind text, acc_currency text)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE conn_id bigint; acc_id bigint;
  slug text := btrim(regexp_replace(lower(platform), '[^a-z0-9а-я]+', '-', 'g'), '-');
BEGIN
  IF slug = '' THEN PERFORM api.fail('missing_platform'); END IF;
  INSERT INTO connections (provider, external_id, name) VALUES ('import', slug, platform)
  ON CONFLICT (user_id, provider, external_id) DO UPDATE SET updated_at = now(), status = 'active'
  RETURNING id INTO conn_id;
  INSERT INTO accounts (connection_id, external_id, name, kind, currency)
  VALUES (conn_id, acc_external, acc_name, acc_kind, acc_currency)
  ON CONFLICT (connection_id, external_id) DO UPDATE SET updated_at = now()
  RETURNING id INTO acc_id;
  RETURN acc_id;
END $$;

-- Most transactions one user may have (security audit 2, 11.11.2026): with public sign-up, statement import
-- and manual entry must not let one account fill the database. Bank sync (sync.store) is not limited here.
CREATE OR REPLACE FUNCTION api.max_transactions() RETURNS int
LANGUAGE sql IMMUTABLE AS $$ SELECT 100000 $$;

-- Fails too_many_transactions:<max> when n more transactions would take the user past api.max_transactions().
CREATE OR REPLACE FUNCTION api.check_transaction_room(n int) RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF (SELECT count(*) FROM transactions) + n > api.max_transactions() THEN
    PERFORM api.fail('too_many_transactions:' || api.max_transactions());
  END IF;
END $$;

-- An IBAN as stored: upper case, no spaces; NULL when empty; invalid_iban when it isn't one.
CREATE OR REPLACE FUNCTION api.norm_iban(v text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE x text := upper(regexp_replace(coalesce(v, ''), '\s+', '', 'g'));
BEGIN
  IF x = '' THEN RETURN NULL; END IF;
  IF x !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{8,30}$' THEN PERFORM api.fail('invalid_iban'); END IF;
  RETURN x;
END $$;

-- What is stored of an IBAN (02.12.2026, data minimisation): the country and the last 4 characters, "BG…5501".
-- Within one user's few accounts that is enough to tell which account a statement belongs to, and a database
-- copy holds no full account number. A value already short comes back as it is; NULL when empty.
CREATE OR REPLACE FUNCTION api.short_iban(v text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE x text := upper(regexp_replace(coalesce(v, ''), '\s+', '', 'g'));
BEGIN
  IF x = '' THEN RETURN NULL; END IF;
  IF x ~ '^[A-Z]{2}…[A-Z0-9]{4}$' THEN RETURN x; END IF;
  x := api.norm_iban(x);
  RETURN left(x, 2) || '…' || right(x, 4);
END $$;

-- A new account for statement imports (27.11.2026): { bank, name, kind: bank|credit_card, currency, iban? }.
-- One bank (connection) holds any number of accounts, each named by the owner ("Current account", "Credit card").
-- The same IBAN and currency (one Revolut IBAN holds several), or the same bank + name + kind + currency, returns the
-- account that already exists, so a second "new account" for the same statement never splits it in two.
CREATE OR REPLACE FUNCTION api.new_import_account(n jsonb) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  bank text := api.req_text(n, 'bank', 60);
  nm text := api.req_text(n, 'name', 80);
  k text := coalesce(nullif(n->>'kind', ''), 'bank');
  cur text := api.currency(n, 'currency');
  ib text := api.short_iban(n->>'iban');
  slug text := btrim(regexp_replace(lower(bank), '[^a-z0-9а-я]+', '-', 'g'), '-');
  conn_id bigint; acc_id bigint;
BEGIN
  IF k NOT IN ('bank', 'credit_card') THEN PERFORM api.fail('invalid_account_kind'); END IF;
  IF slug = '' THEN PERFORM api.fail('missing_field:bank'); END IF;
  IF ib IS NOT NULL THEN
    SELECT a.id INTO acc_id FROM accounts a JOIN connections c ON c.id = a.connection_id
    WHERE c.provider = 'import' AND a.iban = ib AND a.currency = cur ORDER BY a.id LIMIT 1;
    IF acc_id IS NOT NULL THEN RETURN acc_id; END IF;
  END IF;
  INSERT INTO connections (provider, external_id, name) VALUES ('import', slug, bank)
  ON CONFLICT (user_id, provider, external_id) DO UPDATE SET updated_at = now(), status = 'active'
  RETURNING id INTO conn_id;
  SELECT a.id INTO acc_id FROM accounts a
  WHERE a.connection_id = conn_id AND lower(a.name) = lower(nm) AND a.kind = k AND a.currency = cur
    AND (ib IS NULL OR coalesce(a.iban, ib) = ib) ORDER BY a.id LIMIT 1;
  IF acc_id IS NOT NULL THEN
    UPDATE accounts SET iban = ib WHERE id = acc_id AND iban IS NULL AND ib IS NOT NULL;
  ELSE
    INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban)
    VALUES (conn_id, 'acc-' || gen_random_uuid(), nm, k, cur, ib) RETURNING id INTO acc_id;
  END IF;
  RETURN acc_id;
END $$;

-- An IBAN read from a statement: the short form, or NULL when it can't be one (masked, cut off).
CREATE OR REPLACE FUNCTION api.read_iban(v text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x ~ '^[A-Z]{2}([0-9]{2}[A-Z0-9]{8,30}|…[A-Z0-9]{4})$' THEN api.short_iban(x) END
  FROM (SELECT upper(regexp_replace(coalesce(v, ''), '\s+', '', 'g')) AS x) s
$$;

-- A currency as a statement writes it ("€", "EURO", "лв.") as its code; the account's when it isn't readable.
CREATE OR REPLACE FUNCTION api.currency_code(v text, dflt text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x IN ('€', 'EURO', 'EUROS', 'ЕВРО') THEN 'EUR' WHEN x IN ('ЛВ', 'ЛЕВ', 'ЛЕВА', 'LV', 'LEV', 'LEVA') THEN 'BGN' WHEN x IN ('$', 'US$') THEN 'USD'
    WHEN x = '£' THEN 'GBP' WHEN x = 'ZŁ' THEN 'PLN' WHEN x = 'LEI' THEN 'RON' WHEN x ~ '^[A-Z]{3}$' THEN x ELSE dflt END
  FROM (SELECT upper(btrim(coalesce(v, ''), ' .')) AS x) s
$$;

-- One row of a statement, and the transaction it already is in the account (api.match_rows).
DROP TYPE IF EXISTS api.file_row CASCADE;
CREATE TYPE api.file_row AS (ord int, day date, amount numeric, currency text, descr text, cp text, skip boolean, twin bigint, likely boolean);

-- The rows of a statement with the transaction each one already is (twin), one to one. First the same day, amount and
-- currency, up to as many as the account has: the text may differ between two statements (or two AI readings) without
-- making a duplicate, and two real equal payments on a day stay two. Rows the user left out (skip) come first, then the
-- likest text. Then likely ones: the same payment booked up to 3 days apart with a similar text, where this file or one
-- imported before covers the other's day; the user decides about those. A row the user corrected (a misread amount or
-- day) counts as it was read and as it is now (api.faces). p_cur: the currency of rows that name none, by default the
-- account's. Rows in leva are compared, and stored, in euros.
CREATE FUNCTION api.match_rows(p_acc bigint, p_rows jsonb, p_cur text DEFAULT NULL) RETURNS api.file_row[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
  cur text := coalesce(p_cur, (SELECT a.currency FROM accounts a WHERE a.id = p_acc));
  r api.file_row[]; used bigint[] := '{}'; lo date; hi date; m record;
BEGIN
  SELECT array_agg(ROW(s.ord, s.day, api.no_leva(s.amount, c.code), api.no_leva(c.code), left(coalesce(s.v->>'description', ''), 300),
      left(nullif(s.v->>'counterparty', ''), 200), coalesce((s.v->>'skip')::boolean, false), NULL, false)::api.file_row ORDER BY s.ord), min(s.day), max(s.day)
  INTO r, lo, hi
  FROM (SELECT x.ord, x.v, api.try_date(x.v->>'date') AS day,
      CASE WHEN x.v->>'amount' ~ '^-?[0-9]+(\.[0-9]+)?$' AND abs((x.v->>'amount')::numeric) <= 1e12 THEN round((x.v->>'amount')::numeric, 4) END AS amount
    FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS x(v, ord)) s
  CROSS JOIN LATERAL (SELECT api.currency_code(s.v->>'currency', cur) AS code) c;
  FOR m IN
    WITH h AS MATERIALIZED (
      SELECT t.id, v.*, t.currency, b.descr FROM transactions t CROSS JOIN LATERAL api.bank_side(t) b CROSS JOIN LATERAL api.faces(t) v
      WHERE t.account_id = p_acc AND NOT t.is_pending AND (t.booked_at BETWEEN lo - 3 AND hi + 3 OR t.bank_values IS NOT NULL))
    SELECT i.ord, h.id, k.rank FROM unnest(r) i JOIN h ON h.amount = i.amount AND h.currency = i.currency AND abs(h.day - i.day) <= 3
    CROSS JOIN LATERAL (SELECT CASE WHEN h.day = i.day THEN CASE WHEN api.norm_text(h.descr) = api.norm_text(i.descr) THEN 1 WHEN api.similar_text(h.descr, i.descr) THEN 2 ELSE 3 END
      WHEN api.similar_text(h.descr, i.descr) AND (h.day BETWEEN lo AND hi
        OR EXISTS (SELECT 1 FROM imported_files f WHERE f.account_id = p_acc AND i.day BETWEEN f.period_from AND f.period_to)) THEN 4 END AS rank) k
    WHERE k.rank IS NOT NULL ORDER BY k.rank = 4, h.guess, i.skip DESC, k.rank, abs(h.day - i.day), i.ord, h.id
  LOOP
    CONTINUE WHEN r[m.ord].twin IS NOT NULL OR m.id = ANY(used);
    r[m.ord].twin := m.id; r[m.ord].likely := m.rank = 4;
    used := used || m.id;
  END LOOP;
  RETURN r;
END $$;

-- Confirmed rows from a statement import into one account:
--   { account_id, iban? }                                    an imported account the owner picked (27.11.2026)
--   { new_account: { bank, name, kind, currency, iban? } }   a new one (api.new_import_account)
--   { platform, currency, account_kind? }                    older clients: one account per name and currency
-- plus rows: [{date, amount, description, counterparty?, currency?, skip?}], files: [{sha256, name, rows}], iban? (as read
-- from the statement) and closing_balance?: { amount, date?, currency? }. rows is everything the statement has: the
-- ones the user left out come with skip, are never stored and still count when repeats are counted. Amounts in leva
-- become euros, also the closing balance, and so does a new account.
-- Before 27.11.2026 the Import page sent the AI's guess of the bank's name as platform, so one bank account
-- could end up split over several names; the owner now picks the account, and accounts.merge joins old splits.
CREATE OR REPLACE FUNCTION api.f_transactions__import(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  platform text;
  cur text;
  stated text; -- the currency named for the whole statement, of the rows that name none
  acc_kind text := coalesce(nullif(p->>'account_kind', ''), 'bank');
  acc accounts;
  acc_id bigint;
  ib text := api.read_iban(p->>'iban');
  r api.file_row[];
  there bigint[];
  bad text;
  fid bigint;
  new_ids bigint[];
  cb jsonb := CASE WHEN jsonb_typeof(p->'closing_balance') = 'object' THEN p->'closing_balance' END;
  cb_seq bigint;
  cb_day date;
  cb_amount numeric;
  first_day date;
  last_day date;
  kept boolean := false;
BEGIN
  IF jsonb_typeof(p->'rows') <> 'array' OR jsonb_array_length(p->'rows') = 0 THEN PERFORM api.fail('no_rows'); END IF;
  IF cb IS NOT NULL AND (api.opt_num(cb, 'amount') IS NULL OR abs(api.opt_num(cb, 'amount')) > 1e12) THEN
    PERFORM api.fail('missing_field:closing_balance');
  END IF;
  IF jsonb_array_length(p->'rows') > 2000 THEN PERFORM api.fail('too_many_rows'); END IF;
  PERFORM api.check_transaction_room((SELECT count(*)::int FROM jsonb_array_elements(p->'rows') x WHERE NOT coalesce((x->>'skip')::boolean, false)));
  -- Every row to store a real date (1900-2100) and an amount within 1e12, or nothing is saved: row_invalid:<n>.
  SELECT 'row_invalid:' || min(ord) INTO bad FROM jsonb_array_elements(p->'rows') WITH ORDINALITY AS x(v, ord)
  WHERE NOT coalesce((v->>'skip')::boolean, false) AND (NOT coalesce(api.try_date(v->>'date') BETWEEN DATE '1900-01-01' AND DATE '2100-12-31', false)
    OR NOT coalesce(CASE WHEN v->>'amount' ~ '^-?[0-9]+(\.[0-9]+)?$' THEN abs((v->>'amount')::numeric) <= 1e12 END, false))
  HAVING count(*) > 0;
  IF bad IS NOT NULL THEN PERFORM api.fail(bad); END IF;
  IF nullif(p->>'account_id', '') IS NOT NULL THEN
    -- An account the owner picked: only their own imported bank or card account (another user's is not found).
    SELECT a.* INTO acc FROM accounts a JOIN connections c ON c.id = a.connection_id
    WHERE a.id = (p->>'account_id')::bigint AND c.provider = 'import' AND a.kind IN ('bank', 'credit_card');
    IF acc.id IS NULL THEN PERFORM api.fail('import_account_only'); END IF;
    acc_id := acc.id;
    IF acc.iban IS NULL AND ib IS NOT NULL THEN
      UPDATE accounts SET iban = ib, updated_at = now() WHERE id = acc_id;
    END IF;
  ELSIF jsonb_typeof(p->'new_account') = 'object' THEN
    stated := nullif(p->'new_account'->>'currency', '');
    acc_id := api.new_import_account(p->'new_account' || jsonb_build_object('currency', api.no_leva(stated))
      || CASE WHEN nullif(p->'new_account'->>'iban', '') IS NULL THEN jsonb_build_object('iban', ib) ELSE '{}' END);
  ELSE
    platform := api.req_text(p, 'platform', 80);
    stated := nullif(p->>'currency', '');
    cur := api.currency(jsonb_build_object('currency', api.no_leva(stated)), 'currency');
    IF acc_kind NOT IN ('bank', 'credit_card') THEN PERFORM api.fail('invalid_account_kind'); END IF;
    acc_id := CASE acc_kind
      WHEN 'credit_card' THEN api.import_account(platform, 'card-' || lower(cur), platform || ' ' || api.tpl('account.card') || ' (' || cur || ')', 'credit_card', cur)
      ELSE api.import_account(platform, 'cash-' || lower(cur), platform || ' (' || cur || ')', 'bank', cur) END;
  END IF;
  SELECT a.currency, c.name INTO cur, platform FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE a.id = acc_id;
  fid := api.first_file_id(api.record_import_files(p, 'transactions', platform));

  -- Overlapping statements (26.11.2026): a statement for half of November and then one for the whole month
  -- add only what is new (api.match_rows). A likely repeat is stored when the user ticked it.
  r := api.match_rows(acc_id, p->'rows', api.currency_code(stated, cur));
  there := ARRAY(SELECT x.twin FROM unnest(r) x WHERE x.twin IS NOT NULL AND (x.skip OR NOT x.likely));
  UPDATE transactions SET also_in = also_in || fid WHERE fid IS NOT NULL AND id = ANY(there);
  WITH ins AS (
    INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, import_id)
    SELECT acc_id, 'import-' || gen_random_uuid(), x.day, x.amount, x.currency, x.descr, x.cp, fid
    FROM unnest(r) x WHERE NOT x.skip AND (x.twin IS NULL OR x.likely) ORDER BY x.ord
    RETURNING id
  )
  SELECT coalesce(array_agg(id), '{}') INTO new_ids FROM ins;
  -- Statement coverage: the file of this import covers this account from its first to its last row.
  SELECT min(x.day), max(x.day) INTO first_day, last_day FROM unnest(r) x;
  UPDATE imported_files SET account_id = acc_id, period_from = first_day, period_to = last_day WHERE id = fid;
  -- The balance at the end of the statement (27.11.2026): { amount, date?, currency? } (a card: minus what is owed;
  -- date: the statement's last day, default its last row; currency: default that of its rows). The account's balance follows from it, unless a
  -- newer one is known (api.anchor): then balance_kept. A day beyond today and the last row is a misreading.
  IF cb IS NOT NULL THEN
    cb_day := least(coalesce(api.opt_date(cb, 'date'), last_day), greatest(current_date, last_day));
    cb_seq := nextval('transactions_id_seq');
    cb_amount := round(api.to_currency(api.opt_num(cb, 'amount'), api.currency_code(cb->>'currency',
      (SELECT CASE WHEN count(DISTINCT x.c) = 1 THEN min(x.c) ELSE cur END FROM (SELECT api.currency_code(v->>'currency', api.currency_code(stated, cur)) AS c FROM jsonb_array_elements(p->'rows') v) x)), cur), 2);
    IF cb_amount IS NULL THEN PERFORM api.fail('missing_field:closing_balance'); END IF; -- a currency without a rate
    IF fid IS NOT NULL THEN
      UPDATE imported_files SET closing_amount = cb_amount, closing_date = cb_day, closing_seq = cb_seq WHERE id = fid;
    ELSE
      UPDATE accounts SET anchor_amount = cb_amount, anchor_date = cb_day, anchor_seq = cb_seq, anchor_day_end = false
      WHERE id = acc_id AND cb_day >= coalesce((SELECT k.day FROM api.anchor(acc_id) k), cb_day);
    END IF;
    kept := (SELECT k.seq FROM api.anchor(acc_id) k) IS DISTINCT FROM cb_seq;
  END IF;
  PERFORM api.roll_balance(acc_id);
  PERFORM api.apply_category_rules(new_ids);
  -- skipped: the rows the account had already.
  RETURN jsonb_build_object('ok', true, 'inserted', cardinality(new_ids), 'skipped', cardinality(there), 'account_id', acc_id,
    'balance_kept', kept);
END $$;

-- Which rows of a statement the account already has (27.11.2026), for the Import review, which shows them
-- greyed out and unticked: { account_id, rows } → { existing: [row index, from 0], likely: [row index] }, matched as the
-- import does. likely: the same amount and a similar text within 3 days, but another day; the user decides.
CREATE OR REPLACE FUNCTION api.f_transactions__import_check(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE acc_id bigint;
BEGIN
  SELECT a.id INTO acc_id FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE a.id = api.req_num(p, 'account_id')::bigint AND c.provider = 'import' AND a.kind IN ('bank', 'credit_card');
  IF acc_id IS NULL THEN PERFORM api.fail('import_account_only'); END IF;
  IF jsonb_typeof(p->'rows') <> 'array' THEN PERFORM api.fail('no_rows'); END IF;
  IF jsonb_array_length(p->'rows') > 2000 THEN PERFORM api.fail('too_many_rows'); END IF;
  RETURN (SELECT jsonb_build_object(
      'existing', coalesce(jsonb_agg(x.ord - 1 ORDER BY x.ord) FILTER (WHERE x.twin IS NOT NULL AND NOT x.likely), '[]'),
      'likely', coalesce(jsonb_agg(x.ord - 1 ORDER BY x.ord) FILTER (WHERE x.likely), '[]'))
    FROM unnest(api.match_rows(acc_id, p->'rows')) x);
END $$;

-- Text as rules see it: lower case, letters only, single spaces ("SPOTIFY P00A0BC123,Stockholm" → "spotify p a bc stockholm").
CREATE OR REPLACE FUNCTION api.norm_text(v text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(lower(coalesce(v, '')), '[^[:alpha:]]+', ' ', 'g'))
$$;

-- The pattern a "remember for all" rule uses: the payee, or the merchant inside a card line (Postbank:
-- "Транзакция с ДК …,Покупка на ПОС,…,4.99/978,Spotify P00A0BC123,Stockholm"), else the description;
-- its first two words of 3+ letters, so card numbers, dates and booking codes don't make it unique.
CREATE OR REPLACE FUNCTION api.rule_key(counterparty text, description text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(array_to_string((ARRAY(
    SELECT w FROM unnest(string_to_array(api.norm_text(coalesce(
      nullif(btrim(counterparty), ''),
      (regexp_match(coalesce(description, ''), '[0-9]+[.,][0-9]{2}/[0-9]{3},([^,\n]+)'))[1],
      description)), ' ')) WITH ORDINALITY AS u(w, i)
    WHERE length(w) >= 3 ORDER BY i LIMIT 2)), ' '), '')
$$;

-- Uncategorised transactions get the category of the longest rule pattern they contain.
--   p_ids: only these rows (what an import, sync or unlink just added or freed): the usual call.
--   NULL:  the newest p_limit uncategorised rows (a new rule, the hourly job).
-- Bounded (security audit run-2, lead #7): it used to join every uncategorised row against every rule on
-- every import, normalising the text per pair, so one owner's data could hold the database for minutes.
DROP FUNCTION IF EXISTS api.apply_category_rules();
CREATE OR REPLACE FUNCTION api.apply_category_rules(p_ids bigint[] DEFAULT NULL, p_limit int DEFAULT 20000) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  IF p_ids IS NOT NULL AND cardinality(p_ids) = 0 THEN RETURN 0; END IF;
  IF NOT EXISTS (SELECT 1 FROM category_rules) THEN RETURN 0; END IF;
  WITH tx AS MATERIALIZED (
    SELECT t2.id, api.norm_text(coalesce(t2.counterparty, '') || ' ' || coalesce(t2.description, '')) AS txt
    FROM transactions t2
    WHERE t2.category_source IS NULL AND (p_ids IS NULL OR t2.id = ANY(p_ids))
    ORDER BY t2.id DESC
    LIMIT CASE WHEN p_ids IS NULL THEN greatest(p_limit, 0) END
  ), r AS MATERIALIZED (
    SELECT cr.category_id, api.norm_text(cr.pattern) AS pat, length(cr.pattern) AS len
    FROM category_rules cr JOIN categories c ON c.id = cr.category_id AND NOT c.is_archived
  ), x AS (
    SELECT DISTINCT ON (tx.id) tx.id, r.category_id
    FROM tx JOIN r ON r.pat <> '' AND tx.txt LIKE '%' || r.pat || '%'
    ORDER BY tx.id, r.len DESC
  )
  UPDATE transactions t SET category_id = x.category_id, category_source = 'rule'
  FROM x WHERE t.id = x.id AND t.category_source IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION api.f_categories__list(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE m_start date := api.month_start(p->>'month');
BEGIN
  RETURN jsonb_build_object('items', coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', c.id, 'name', c.name, 'kind', c.kind, 'icon', c.icon, 'color', c.color,
      'monthly_budget', c.monthly_budget, 'sort_order', c.sort_order, 'is_archived', c.is_archived,
      'tx_count', (SELECT count(*) FROM transactions t WHERE t.category_id = c.id),
      'month_total_eur', (
        SELECT round(coalesce(sum(t.flow_eur), 0), 2) FROM api.v_transactions t
        WHERE t.category_id = c.id AND t.booked_at >= m_start AND t.booked_at < (m_start + interval '1 month')::date AND NOT t.is_pending
      )
    ) ORDER BY c.is_archived, c.sort_order, c.name)
    FROM categories c
  ), '[]'));
END $$;

CREATE OR REPLACE FUNCTION api.f_categories__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r categories; k text := coalesce(nullif(p->>'kind', ''), 'expense');
BEGIN
  IF k NOT IN ('expense', 'income', 'transfer') THEN PERFORM api.fail('invalid_category_kind'); END IF;
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO categories (name, kind, icon, color, monthly_budget, sort_order)
    VALUES (api.req_text(p, 'name', 60), k, api.opt_text(p, 'icon', 40), api.opt_text(p, 'color', 20),
      api.check_amount(api.opt_num(p, 'monthly_budget')), coalesce((p->>'sort_order')::int, 150))
    RETURNING * INTO r;
  ELSE
    UPDATE categories SET
      name = coalesce(api.opt_text(p, 'name', 60), name),
      kind = k,
      icon = CASE WHEN p ? 'icon' THEN api.opt_text(p, 'icon', 40) ELSE icon END,
      color = CASE WHEN p ? 'color' THEN api.opt_text(p, 'color', 20) ELSE color END,
      monthly_budget = CASE WHEN p ? 'monthly_budget' THEN api.check_amount(api.opt_num(p, 'monthly_budget')) ELSE monthly_budget END,
      sort_order = coalesce((p->>'sort_order')::int, sort_order)
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('category_not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
EXCEPTION WHEN unique_violation THEN
  PERFORM api.fail('category_exists');
  RETURN NULL;
END $$;

-- Archive (or restore) a category: { id, archived }. Its transactions keep it; it is no longer offered
-- when categorising, its rules stop applying, and its budget no longer counts.
CREATE OR REPLACE FUNCTION api.f_categories__archive(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r categories;
BEGIN
  UPDATE categories SET is_archived = coalesce((p->>'archived')::boolean, true)
  WHERE id = api.req_num(p, 'id')::bigint RETURNING * INTO r;
  IF r.id IS NULL THEN PERFORM api.fail('category_not_found'); END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- An archived category can't be chosen for a transaction.
-- A category id the user may use: their own (row-level security hides other users'), and not archived.
CREATE OR REPLACE FUNCTION api.check_category(cat_id bigint) RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF cat_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id = cat_id) THEN
    PERFORM api.fail('category_not_found');
  END IF;
  IF cat_id IS NOT NULL AND EXISTS (SELECT 1 FROM categories WHERE id = cat_id AND is_archived) THEN
    PERFORM api.fail('category_archived');
  END IF;
END $$;

-- Its linked transfers go to another transfer category; the other transactions back to the rules and the AI.
CREATE OR REPLACE FUNCTION api.f_categories__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE cat bigint := (p->>'id')::bigint; ids bigint[];
BEGIN
  ids := ARRAY(SELECT id FROM transactions WHERE category_id = cat);
  DELETE FROM categories WHERE id = cat;
  UPDATE transactions SET category_source = NULL WHERE id = ANY(ids) AND transfer_peer_id IS NULL;
  IF EXISTS (SELECT 1 FROM transactions WHERE id = ANY(ids) AND transfer_peer_id IS NOT NULL) THEN
    cat := api.transfer_category();
    UPDATE transactions SET category_id = cat WHERE id = ANY(ids) AND transfer_peer_id IS NOT NULL;
  END IF;
  PERFORM api.apply_category_rules(ids);
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_rules__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'pattern', r.pattern, 'category_id', r.category_id, 'category_name', c.name, 'created_at', r.created_at
  ) ORDER BY r.pattern), '[]'))
  FROM category_rules r JOIN categories c ON c.id = r.category_id
$$;

-- Deletes a rule; unless undo = false, the transactions it categorised become uncategorised again, so the
-- assistant categorises them afresh within the hour.
CREATE OR REPLACE FUNCTION api.f_rules__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r category_rules; n int := 0;
BEGIN
  DELETE FROM category_rules WHERE id = (p->>'id')::bigint RETURNING * INTO r;
  IF r.id IS NOT NULL AND coalesce((p->>'undo')::boolean, true) THEN
    UPDATE transactions SET category_id = NULL, category_source = NULL
    WHERE category_source = 'rule' AND category_id = r.category_id
      AND api.norm_text(coalesce(counterparty, '') || ' ' || coalesce(description, '')) LIKE '%' || api.norm_text(r.pattern) || '%';
    GET DIAGNOSTICS n = ROW_COUNT;
  END IF;
  RETURN jsonb_build_object('ok', true, 'reset', n);
END $$;

-- "Re-categorise these": the transactions matching the list's filter (same filters as transactions.list)
-- lose their category, and the assistant categorises them again within the hour.
CREATE OR REPLACE FUNCTION api.f_transactions__recategorize(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  d_from date := coalesce(nullif(p->>'from', '')::date, current_date - 29); -- 30 days with today, as in dashboard.cashflow
  d_to date := coalesce(nullif(p->>'to', '')::date, current_date);
  q text := api.like_text(p->>'q');
  cat text := nullif(p->>'category_id', '');
  acc bigint := nullif(p->>'account_id', '')::bigint;
  dir text := nullif(p->>'direction', '');
  n int;
BEGIN
  IF cat IS NULL OR cat = 'none' THEN PERFORM api.fail('choose_category'); END IF;
  UPDATE transactions SET category_id = NULL, category_source = NULL
  WHERE id IN (
    SELECT t.id FROM api.v_transactions t
    WHERE t.booked_at BETWEEN d_from AND d_to AND t.category_id = cat::bigint
      AND t.transfer_peer_id IS NULL -- linked transfers stay linked
      AND (acc IS NULL OR t.account_id = acc)
      AND (q IS NULL OR t.description ILIKE '%' || q || '%' OR t.counterparty ILIKE '%' || q || '%' OR t.note ILIKE '%' || q || '%')
      AND api.in_direction(dir, t.flow, t.amount, t.direction_unknown));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'reset', n);
END $$;

-- ===========================================================================
-- budget.* / plan.* / income.* / expenses.*
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_budget__month(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  m_start date := api.month_start(p->>'month');
  m_end date := (api.month_start(p->>'month') + interval '1 month')::date;
  tot jsonb := api.budget_totals(m_start, m_end);
BEGIN
  RETURN jsonb_build_object(
    'period', to_char(m_start, 'YYYY-MM'),
    'unvalued', tot->'unvalued',
    'totals', (tot - 'unvalued') || jsonb_build_object(
      'uncategorized_eur', (SELECT round(coalesce(-sum(amount_eur), 0), 2) FROM api.v_transactions
        WHERE category_id IS NULL AND amount < 0 AND booked_at >= m_start AND booked_at < m_end AND NOT is_pending)
    ),
    'categories', coalesce((
      WITH t AS MATERIALIZED (  -- the month added up once, not once per category
        SELECT category_id, sum(flow_eur) AS spent, count(*) AS n FROM api.v_transactions
        WHERE booked_at >= m_start AND booked_at < m_end AND NOT is_pending GROUP BY 1
      )
      SELECT jsonb_agg(x ORDER BY (x->>'spent_eur')::numeric DESC) FROM (
        SELECT jsonb_build_object(
          'id', c.id, 'name', c.name, 'kind', c.kind, 'icon', c.icon, 'color', c.color,
          'budget_eur', CASE WHEN NOT c.is_archived THEN c.monthly_budget END,
          'spent_eur', round(coalesce(t.spent, 0), 2),
          'count', coalesce(t.n, 0)
        ) AS x
        FROM categories c LEFT JOIN t ON t.category_id = c.id
        WHERE c.kind <> 'transfer' AND (NOT c.is_archived OR t.n > 0)
      ) s
    ), '[]'),
    'daily', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', d, 'spent', s, 'count', n) ORDER BY d) FROM (
        SELECT booked_at AS d, round(sum(flow_eur), 2) AS s, count(*) AS n FROM api.v_transactions
        WHERE flow = 'expense' AND booked_at >= m_start AND booked_at < m_end AND NOT is_pending
        GROUP BY booked_at
      ) dd
    ), '[]'),
    'last_months', coalesce((
      SELECT jsonb_agg(jsonb_build_object('period', to_char(ms, 'YYYY-MM')) || api.cashflow(ms::date, (ms + interval '1 month')::date) ORDER BY ms)
      FROM generate_series(m_start - interval '5 months', m_start::timestamp, interval '1 month') ms
    ), '[]'),
    'plan', api.f_plan__summary('{}')->'totals'
  );
END $$;

-- Spending per day for the heatmap on the Budget page: { year } is a calendar year, empty = the last 12 months
-- (365 days to today). Expenses count as in budget.month's daily, so the days add up to the month's spending; a day
-- with more refunds than spending is negative. Only days with spending are listed; 'years' are the years that have any, newest first.
CREATE OR REPLACE FUNCTION api.f_budget__daily(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  y text := nullif(btrim(coalesce(p->>'year', '')), '');
  d_from date := current_date - 364;
  d_to date := current_date;
BEGIN
  IF y IS NOT NULL THEN
    IF y !~ '^[0-9]{4}$' OR y::int NOT BETWEEN 1900 AND extract(year FROM current_date)::int + 1 THEN PERFORM api.fail('invalid_year'); END IF;
    d_from := make_date(y::int, 1, 1);
    d_to := make_date(y::int, 12, 31);
  END IF;
  RETURN jsonb_build_object(
    'from', d_from,
    'to', d_to,
    'days', coalesce((
      SELECT jsonb_agg(jsonb_build_object('date', d, 'spent', s, 'count', n) ORDER BY d) FROM (
        SELECT booked_at AS d, round(sum(flow_eur), 2) AS s, count(*) AS n FROM api.v_transactions
        WHERE flow = 'expense' AND NOT is_pending AND booked_at BETWEEN d_from AND d_to
        GROUP BY booked_at
      ) dd
    ), '[]'),
    'years', coalesce((
      SELECT jsonb_agg(yr ORDER BY yr DESC) FROM (
        SELECT DISTINCT extract(year FROM booked_at)::int AS yr FROM api.v_transactions
        WHERE flow = 'expense' AND NOT is_pending
      ) yy
    ), '[]')
  );
END $$;

CREATE OR REPLACE FUNCTION api.f_plan__summary(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH inc AS (
    SELECT i.*, round(api.to_eur(api.monthly_equiv(i.amount, i.frequency), i.currency), 2) AS monthly_eur FROM income_sources i
  ), exp AS (
    SELECT e.*, c.name AS category_name, round(api.to_eur(api.monthly_equiv(e.amount, e.frequency), e.currency), 2) AS monthly_eur
    FROM planned_expenses e LEFT JOIN categories c ON c.id = e.category_id
  ), inv AS (
    SELECT round(coalesce(sum(api.to_eur(api.recurring_amount(ri), ri.currency)), 0), 2) AS monthly_eur FROM recurring_investments ri WHERE ri.is_active
  )
  SELECT jsonb_build_object(
    'income', coalesce((SELECT jsonb_agg(to_jsonb(inc) ORDER BY inc.amount DESC) FROM inc), '[]'),
    'expenses', coalesce((SELECT jsonb_agg(to_jsonb(exp) ORDER BY exp.amount DESC) FROM exp), '[]'),
    'totals', jsonb_build_object(
      'income_monthly_eur', (SELECT coalesce(sum(monthly_eur), 0) FROM inc WHERE is_active),
      'expenses_monthly_eur', (SELECT coalesce(sum(monthly_eur), 0) FROM exp WHERE is_active),
      'investments_monthly_eur', (SELECT monthly_eur FROM inv),
      'free_monthly_eur', (SELECT coalesce(sum(monthly_eur), 0) FROM inc WHERE is_active)
        - (SELECT coalesce(sum(monthly_eur), 0) FROM exp WHERE is_active)
        - (SELECT monthly_eur FROM inv)
    )
  )
$$;

CREATE OR REPLACE FUNCTION api.check_frequency(f text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF coalesce(f, 'monthly') NOT IN ('weekly', 'monthly', 'quarterly', 'yearly') THEN PERFORM api.fail('invalid_frequency'); END IF;
  RETURN coalesce(f, 'monthly');
END $$;

-- A day of the month for the plan (1-31), or NULL.
CREATE OR REPLACE FUNCTION api.check_day(p jsonb) RETURNS int
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := nullif(btrim(coalesce(p->>'day_of_month', '')), '');
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  IF v !~ '^[0-9]{1,2}$' OR v::int NOT BETWEEN 1 AND 31 THEN PERFORM api.fail('invalid_day'); END IF;
  RETURN v::int;
END $$;

CREATE OR REPLACE FUNCTION api.f_income__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r income_sources;
BEGIN
  PERFORM api.check_amount(api.req_num(p, 'amount')), api.check_day(p);
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO income_sources (name, amount, currency, frequency, day_of_month, is_active, note)
    VALUES (api.req_text(p, 'name', 100), api.req_num(p, 'amount'), api.currency(p, 'currency'),
      api.check_frequency(nullif(p->>'frequency', '')), nullif(p->>'day_of_month', '')::int,
      coalesce((p->>'is_active')::boolean, true), api.opt_text(p, 'note'))
    RETURNING * INTO r;
  ELSE
    UPDATE income_sources SET name = api.req_text(p, 'name', 100), amount = api.req_num(p, 'amount'),
      currency = api.currency(p, 'currency'), frequency = api.check_frequency(nullif(p->>'frequency', '')),
      day_of_month = nullif(p->>'day_of_month', '')::int, is_active = coalesce((p->>'is_active')::boolean, true),
      note = api.opt_text(p, 'note')
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_income__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM income_sources WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_expenses__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r planned_expenses;
BEGIN
  PERFORM api.check_amount(api.req_num(p, 'amount')), api.check_day(p);
  PERFORM api.check_category(nullif(p->>'category_id', '')::bigint);
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO planned_expenses (name, category_id, amount, currency, frequency, day_of_month, is_active, note)
    VALUES (api.req_text(p, 'name', 100), nullif(p->>'category_id', '')::bigint, api.req_num(p, 'amount'),
      api.currency(p, 'currency'), api.check_frequency(nullif(p->>'frequency', '')), nullif(p->>'day_of_month', '')::int,
      coalesce((p->>'is_active')::boolean, true), api.opt_text(p, 'note'))
    RETURNING * INTO r;
  ELSE
    UPDATE planned_expenses SET name = api.req_text(p, 'name', 100), category_id = nullif(p->>'category_id', '')::bigint,
      amount = api.req_num(p, 'amount'), currency = api.currency(p, 'currency'),
      frequency = api.check_frequency(nullif(p->>'frequency', '')), day_of_month = nullif(p->>'day_of_month', '')::int,
      is_active = coalesce((p->>'is_active')::boolean, true), note = api.opt_text(p, 'note')
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_expenses__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM planned_expenses WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- portfolio.* / assets.*
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_portfolio__holdings(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH pos AS (SELECT * FROM api.v_positions WHERE NOT is_hidden)
  SELECT jsonb_build_object(
    'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', id, 'account_id', account_id, 'account_name', account_name, 'platform', platform, 'provider', provider,
      'asset_id', asset_id, 'symbol', symbol, 'name', asset_name, 'asset_class', asset_class, 'unit', unit,
      'price_source', price_source, 'quantity', quantity, 'avg_cost', avg_cost, 'cost_currency', cost_currency,
      'price', price, 'price_currency', price_currency, 'change_24h_pct', change_24h_pct,
      'value', round(value, 2), 'value_currency', value_currency, 'value_eur', value_eur,
      'cost_eur', cost_eur, 'pnl_eur', pnl_eur, 'unvalued', unvalued,
      'pnl_pct', CASE WHEN cost_eur IS NULL OR cost_eur = 0 THEN NULL ELSE round(pnl_eur / cost_eur * 100, 2) END,
      'note', note, 'updated_at', updated_at
    ) ORDER BY value_eur DESC NULLS LAST) FROM pos), '[]'),
    -- cost and gain only over the positions that have both, so the percentage is right; unpriced: how many have no value
    'totals', (SELECT jsonb_build_object(
      'value_eur', round(coalesce(sum(value_eur), 0), 2),
      'cost_eur', round(coalesce(sum(cost_eur) FILTER (WHERE pnl_eur IS NOT NULL), 0), 2),
      'pnl_eur', round(coalesce(sum(pnl_eur), 0), 2),
      'unpriced', count(*) FILTER (WHERE unvalued IS NOT NULL)) FROM pos),
    'by_class', coalesce((SELECT jsonb_object_agg(asset_class, s) FROM (SELECT asset_class, round(sum(value_eur), 2) s FROM pos GROUP BY 1 HAVING sum(value_eur) <> 0) x), '{}'),
    'by_platform', coalesce((SELECT jsonb_object_agg(platform, s) FROM (SELECT platform, round(sum(value_eur), 2) s FROM pos GROUP BY 1 HAVING sum(value_eur) <> 0) x), '{}'),
    'by_currency', coalesce((SELECT jsonb_object_agg(coalesce(value_currency, '?'), s) FROM (SELECT value_currency, round(sum(value_eur), 2) s FROM pos GROUP BY 1 HAVING sum(value_eur) <> 0) x), '{}'),
    'net_worth', api.net_worth_now()
  )
$$;

-- Find an asset by id, or by (asset_class, symbol), creating it from p.asset when missing.
-- CoinGecko id of a well-known coin ticker (XRP → ripple), so a coin added without its id, or with the
-- ticker typed as the id, still gets a price.
CREATE OR REPLACE FUNCTION api.coingecko_id(sym text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT id FROM (VALUES ('BTC', 'bitcoin'), ('ETH', 'ethereum'), ('SOL', 'solana'), ('XRP', 'ripple'), ('ADA', 'cardano'), ('DOGE', 'dogecoin'), ('DOT', 'polkadot'), ('BNB', 'binancecoin'), ('USDT', 'tether'), ('USDC', 'usd-coin'), ('AVAX', 'avalanche-2'), ('LINK', 'chainlink'), ('LTC', 'litecoin'), ('TRX', 'tron'), ('TON', 'the-open-network'), ('MATIC', 'matic-network'), ('POL', 'polygon-ecosystem-token'), ('ATOM', 'cosmos'), ('XLM', 'stellar'), ('ALGO', 'algorand'), ('NEAR', 'near'), ('SHIB', 'shiba-inu'), ('BCH', 'bitcoin-cash'), ('UNI', 'uniswap'), ('ARB', 'arbitrum'), ('OP', 'optimism'), ('SUI', 'sui'), ('APT', 'aptos'), ('HBAR', 'hedera-hashgraph'), ('ICP', 'internet-computer'), ('FIL', 'filecoin'), ('ETC', 'ethereum-classic'), ('XMR', 'monero'), ('XNO', 'nano'), ('KAS', 'kaspa'), ('INJ', 'injective-protocol'), ('PEPE', 'pepe'), ('AAVE', 'aave'), ('MKR', 'maker'), ('CRO', 'crypto-com-chain'), ('VET', 'vechain'), ('EGLD', 'elrond-erd-2'), ('XTZ', 'tezos'), ('EOS', 'eos'), ('SAND', 'the-sandbox'), ('MANA', 'decentraland'), ('RNDR', 'render-token'), ('RENDER', 'render-token'), ('TAO', 'bittensor'), ('SEI', 'sei-network'), ('TIA', 'celestia'), ('JUP', 'jupiter-exchange-solana'), ('WIF', 'dogwifcoin'), ('BONK', 'bonk'), ('DAI', 'dai'), ('EURC', 'euro-coin'), ('PAXG', 'pax-gold')) m(symbol, id) WHERE m.symbol = upper(sym)
$$;

-- The id the price feed is asked for: a CoinGecko asset with no id, or with its ticker as the id, uses the
-- known id of that ticker.
CREATE OR REPLACE FUNCTION api.price_id(src text, sym text, pid text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN src = 'coingecko' AND (pid IS NULL OR lower(pid) = lower(sym)) THEN coalesce(api.coingecko_id(sym), pid) ELSE pid END
$$;

-- The asset for { asset_id } or { asset: { symbol, asset_class, price_source?, price_symbol?, name?, isin?, private? } }.
-- Shared market assets are the same for everyone, so only a definition nobody can bend becomes shared
-- (security audit, 04.11.2026):
--   - trusted (sync.store: data from the platform's own API) may create shared assets as reported, except
--     ones it marks private (an eToro copy-trading "fund" is one person's portfolio);
--   - a user's own call creates a shared asset only for a known coin: crypto priced by CoinGecko with a known
--     id (api.coingecko_id), stored with that id and its ticker as the name. Anything else a user adds is
--     their private asset, so their name, price feed and ISIN never reach anyone else. Private assets are
--     priced like shared ones (job_price_targets and job_store_prices see them).
-- An asset_id must be visible to the user (shared, or their own): another user's private asset is not found.
DROP FUNCTION IF EXISTS api.resolve_asset(jsonb);
CREATE OR REPLACE FUNCTION api.resolve_asset(p jsonb, trusted boolean DEFAULT false) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  a jsonb := coalesce(p->'asset', p);
  aid bigint := nullif(p->>'asset_id', '')::bigint;
  priv boolean := coalesce((a->>'private')::boolean, false);
  cls text; src text; unit text; sym text; canon text; shared boolean;
BEGIN
  IF aid IS NOT NULL THEN
    PERFORM api.check_asset(aid);
    RETURN aid;
  END IF;
  cls := coalesce(nullif(a->>'asset_class', ''), 'other');
  src := coalesce(nullif(a->>'price_source', ''), CASE WHEN cls IN ('gold', 'silver') THEN 'metals' ELSE 'manual' END);
  unit := coalesce(nullif(a->>'unit', ''), CASE WHEN cls IN ('gold', 'silver') THEN 'g' ELSE 'unit' END);
  IF cls NOT IN ('crypto', 'stock', 'etf', 'fund', 'bond', 'gold', 'silver', 'cash', 'other') THEN PERFORM api.fail('invalid_asset_class'); END IF;
  IF src NOT IN ('coingecko', 'twelvedata', 'metals', 'binance', 'provider', 'manual') THEN PERFORM api.fail('invalid_price_source'); END IF;
  sym := upper(api.req_text(a, 'symbol', 30));
  -- What a file or a platform had in leva is in euros by now (api.no_leva_holding).
  IF api.no_leva(a->>'currency') <> a->>'currency' OR (cls = 'cash' AND sym = 'BGN') THEN PERFORM api.fail('use_euro'); END IF;

  -- The lookups see the shared market assets and the user's own private ones (row-level security);
  -- a manually priced asset prefers the user's private one, any other the shared one.
  -- A stock and an ETF with the same ticker are one asset, the ETF if both exist (platforms label ETFs
  -- differently: IBKR called VWCE a stock, the watchlist an ETF).
  IF priv THEN
    SELECT id INTO aid FROM assets WHERE owner_user_id = api.uid() AND asset_class = cls AND symbol = sym LIMIT 1;
  ELSIF cls IN ('stock', 'etf') THEN
    SELECT id INTO aid FROM assets WHERE asset_class IN ('stock', 'etf') AND symbol = sym
    ORDER BY ((owner_user_id IS NULL) = (src <> 'manual')) DESC, (asset_class = 'etf') DESC, id LIMIT 1;
  ELSE
    SELECT id INTO aid FROM assets WHERE asset_class = cls AND symbol = sym
    ORDER BY ((owner_user_id IS NULL) = (src <> 'manual')) DESC, id LIMIT 1;
  END IF;
  -- Then the same ISIN under another ticker.
  IF aid IS NULL AND NOT priv AND nullif(a->>'isin', '') IS NOT NULL THEN
    SELECT id INTO aid FROM assets WHERE upper(isin) = upper(a->>'isin') ORDER BY (asset_class = 'etf') DESC, id LIMIT 1;
  END IF;
  -- A missing ISIN is filled in from the platform's data, or on the user's own asset; never by a user on a shared one.
  IF aid IS NOT NULL THEN
    UPDATE assets SET isin = coalesce(isin, api.opt_text(a, 'isin', 20))
    WHERE id = aid AND isin IS NULL AND nullif(a->>'isin', '') IS NOT NULL AND (trusted OR owner_user_id = api.uid());
  END IF;
  IF aid IS NULL THEN
    canon := CASE WHEN cls = 'crypto' AND src = 'coingecko' THEN api.coingecko_id(sym) END;
    shared := NOT priv AND src <> 'manual' AND (trusted OR canon IS NOT NULL);
    INSERT INTO assets (owner_user_id, symbol, name, asset_class, currency, isin, price_source, price_symbol, unit)
    VALUES (CASE WHEN shared THEN NULL ELSE api.uid() END, sym,
      CASE WHEN shared AND NOT trusted THEN sym ELSE coalesce(api.opt_text(a, 'name', 120), sym) END, cls,
      api.currency(a, 'currency'), CASE WHEN shared AND NOT trusted THEN NULL ELSE api.opt_text(a, 'isin', 20) END, src,
      CASE WHEN shared AND NOT trusted THEN canon ELSE api.check_price_id(src, api.opt_text(a, 'price_symbol', 60)) END, unit)
    RETURNING id INTO aid;
  END IF;
  RETURN aid;
END $$;

-- A price-feed id a user typed, in the form its source uses (security audit, 05.11.2026): the Price Updater
-- sends all ids in shared requests, so nothing else may get in. NULL stays NULL.
--   coingecko: lower-case id (bitcoin, pax-gold) · twelvedata: a ticker (VWCE, VWCE:XETR) · metals: XAU / XAG
CREATE OR REPLACE FUNCTION api.check_price_id(src text, pid text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF pid IS NULL OR btrim(pid) = '' THEN RETURN NULL; END IF;
  IF (src = 'coingecko' AND pid !~ '^[a-z0-9][a-z0-9-]{0,59}$')
     OR (src = 'twelvedata' AND pid !~ '^[A-Za-z0-9][A-Za-z0-9.:/-]{0,19}$')
     OR (src = 'metals' AND pid NOT IN ('XAU', 'XAG')) THEN
    PERFORM api.fail('invalid_price_id');
  END IF;
  RETURN pid;
END $$;

-- An asset id the user may use: a shared market asset or their own (row-level security hides the others).
CREATE OR REPLACE FUNCTION api.check_asset(aid bigint) RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF aid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assets WHERE id = aid) THEN PERFORM api.fail('asset_not_found'); END IF;
END $$;

-- An account id of the user (row-level security hides other users' accounts).
CREATE OR REPLACE FUNCTION api.check_account(acc_id bigint) RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF acc_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = acc_id) THEN PERFORM api.fail('account_not_found'); END IF;
END $$;

-- The average of an amount per unit (a cost, a price) over two lots of one asset, weighted by quantity. In one
-- currency it stays in it, otherwise both go to EUR. NULL when an amount or a rate is unknown.
CREATE OR REPLACE FUNCTION api.weighted_avg(q1 numeric, a1 numeric, c1 text, q2 numeric, a2 numeric, c2 text, OUT amount numeric, OUT currency text)
LANGUAGE sql STABLE AS $$
  SELECT x.amount, CASE WHEN x.amount IS NOT NULL THEN x.cur END
  FROM (SELECT upper(coalesce(c1, 'EUR')) AS k1, upper(coalesce(c2, 'EUR')) AS k2) k
  CROSS JOIN LATERAL (SELECT CASE WHEN k1 = k2 THEN k1 ELSE 'EUR' END AS cur,
    round((CASE WHEN k1 = k2 THEN a1 * q1 + a2 * q2 ELSE api.to_eur(a1 * q1, k1) + api.to_eur(a2 * q2, k2) END) / nullif(q1 + q2, 0), 8) AS amount) x
$$;

-- Writes one position of a platform's answer or a positions file. add_up: that answer already had a row of the same
-- asset (two listings of one fund, two lots), so this one is added to it: quantities and values add up, cost and
-- price become the weighted average. Otherwise it replaces what was stored.
CREATE OR REPLACE FUNCTION api.store_holding(p_account bigint, p_asset bigint, qty numeric, cost numeric, cost_cur text,
  price numeric, price_cur text, val numeric, val_cur text, add_up boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE h holdings; w record; v1 numeric; k1 text; v2 numeric; k2 text;
BEGIN
  IF add_up THEN
    SELECT * INTO h FROM holdings WHERE account_id = p_account AND asset_id = p_asset;
  END IF;
  IF h.id IS NOT NULL THEN
    IF h.provider_value IS NOT NULL OR val IS NOT NULL THEN
      v1 := coalesce(h.provider_value, h.quantity * h.provider_price);
      k1 := upper(coalesce(CASE WHEN h.provider_value IS NULL THEN h.provider_price_currency ELSE h.provider_value_currency END, 'EUR'));
      v2 := coalesce(val, qty * price);
      k2 := upper(coalesce(CASE WHEN val IS NULL THEN price_cur ELSE val_cur END, 'EUR'));
      val := CASE WHEN k1 = k2 THEN v1 + v2 ELSE api.to_eur(v1, k1) + api.to_eur(v2, k2) END;
      val_cur := CASE WHEN k1 = k2 THEN k1 ELSE 'EUR' END;
    END IF;
    SELECT * INTO w FROM api.weighted_avg(h.quantity, h.avg_cost, h.cost_currency, qty, cost, cost_cur);
    cost := w.amount; cost_cur := w.currency;
    SELECT * INTO w FROM api.weighted_avg(h.quantity, h.provider_price, h.provider_price_currency, qty, price, price_cur);
    IF w.amount IS NOT NULL THEN
      price := w.amount; price_cur := w.currency;
    ELSIF price IS NULL THEN -- a price known for one row is the price of the other too
      price := h.provider_price; price_cur := h.provider_price_currency;
    END IF;
    qty := h.quantity + qty;
  END IF;
  INSERT INTO holdings (account_id, asset_id, quantity, avg_cost, cost_currency, provider_price, provider_price_currency,
    provider_value, provider_value_currency, updated_at)
  VALUES (p_account, p_asset, qty, cost, cost_cur, price, price_cur, val, val_cur, now())
  ON CONFLICT (account_id, asset_id) DO UPDATE SET
    quantity = EXCLUDED.quantity, avg_cost = EXCLUDED.avg_cost, cost_currency = EXCLUDED.cost_currency,
    provider_price = EXCLUDED.provider_price, provider_price_currency = EXCLUDED.provider_price_currency,
    provider_value = EXCLUDED.provider_value, provider_value_currency = EXCLUDED.provider_value_currency, updated_at = now();
END $$;

-- A position as i_sync__store gets it, without leva. Cash in leva is an asset of its own that is counted in leva: it becomes
-- the euro, with its price and cost for one euro.
CREATE OR REPLACE FUNCTION api.no_leva_holding(h jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN h->'asset'->>'asset_class' = 'cash' AND upper(h->'asset'->>'symbol') = 'BGN' THEN x.h || jsonb_build_object(
      'asset', x.h->'asset' || '{"symbol": "EUR", "name": "EUR"}', 'quantity', api.no_leva((h->>'quantity')::numeric, 'BGN'),
      'avg_cost', round(nullif(x.h->>'avg_cost', '')::numeric * api.leva_per_euro(), 8),
      'provider_price', round(nullif(x.h->>'provider_price', '')::numeric * api.leva_per_euro(), 8))
    ELSE x.h END
  FROM (SELECT api.no_leva(api.no_leva(api.no_leva(h, 'avg_cost', 'cost_currency', 8, coalesce(nullif(h->>'provider_value_currency', ''), h->>'provider_price_currency')),
      'provider_price', 'provider_price_currency', 8), 'provider_value', 'provider_value_currency')
    || jsonb_build_object('asset', h->'asset' || jsonb_build_object('currency', api.no_leva(h->'asset'->>'currency'))) AS h) x
$$;

-- Hand-entered holding (Tavex gold, Revolut stocks...) in the "Ръчни активи" account. Added to one already held, it
-- raises the quantity and the average cost covers both lots; without a cost (or a rate for it) the earlier average stays.
CREATE OR REPLACE FUNCTION api.f_portfolio__manual_upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  acc_id bigint;
  aid bigint;
  r holdings;
BEGIN
  SELECT a.id INTO acc_id FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE c.provider = 'manual' AND a.external_id = 'assets';
  PERFORM api.check_quantity(api.req_num(p, 'quantity')), api.check_amount(api.opt_num(p, 'avg_cost')),
    api.check_amount(api.opt_num(p, 'price'));

  IF nullif(p->>'id', '') IS NOT NULL THEN
    UPDATE holdings SET quantity = api.req_num(p, 'quantity'),
      avg_cost = nullif(p->>'avg_cost', '')::numeric,
      cost_currency = CASE WHEN nullif(p->>'avg_cost', '') IS NULL THEN NULL ELSE api.currency(p, 'cost_currency') END,
      note = api.opt_text(p, 'note'), updated_at = now()
    WHERE id = (p->>'id')::bigint AND account_id = acc_id RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('asset_not_found'); END IF;
    aid := r.asset_id;
  ELSE
    aid := api.resolve_asset(p);
    INSERT INTO holdings (account_id, asset_id, quantity, avg_cost, cost_currency, note)
    VALUES (acc_id, aid, api.req_num(p, 'quantity'), nullif(p->>'avg_cost', '')::numeric,
      CASE WHEN nullif(p->>'avg_cost', '') IS NULL THEN NULL ELSE api.currency(p, 'cost_currency') END, api.opt_text(p, 'note'))
    ON CONFLICT (account_id, asset_id) DO UPDATE SET quantity = holdings.quantity + EXCLUDED.quantity,
      (avg_cost, cost_currency) = (
        SELECT coalesce(w.amount, holdings.avg_cost), CASE WHEN w.amount IS NULL THEN holdings.cost_currency ELSE w.currency END
        FROM api.weighted_avg(holdings.quantity, holdings.avg_cost, holdings.cost_currency, EXCLUDED.quantity, EXCLUDED.avg_cost, EXCLUDED.cost_currency) w),
      note = coalesce(EXCLUDED.note, holdings.note), updated_at = now()
    RETURNING * INTO r;
  END IF;

  -- A price typed with the holding: the market price of the user's own private asset, or on a shared
  -- asset the price of this holding only.
  IF nullif(p->>'price', '') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM assets WHERE id = aid AND owner_user_id = api.uid()) THEN
      PERFORM api.f_assets__set_price(jsonb_build_object('asset_id', aid, 'price', p->>'price', 'currency', coalesce(p->>'price_currency', p->>'cost_currency', 'EUR')));
    ELSE
      UPDATE holdings SET provider_price = api.req_num(p, 'price'),
        provider_price_currency = api.currency(p, CASE WHEN nullif(p->>'price_currency', '') IS NULL THEN 'cost_currency' ELSE 'price_currency' END), updated_at = now()
      WHERE id = r.id RETURNING * INTO r;
    END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_portfolio__manual_delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  DELETE FROM holdings h USING accounts a, connections c
  WHERE h.id = (p->>'id')::bigint AND a.id = h.account_id AND c.id = a.connection_id AND c.provider IN ('manual', 'import');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN PERFORM api.fail('delete_manual_assets_only'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- The positions a positions file still holds (for imports.undo): the ones written by it, or by a file saved with it.
CREATE OR REPLACE FUNCTION api.file_holdings(f imported_files) RETURNS bigint[]
LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(h.id), '{}') FROM holdings h JOIN imported_files g ON g.id = h.import_id
  WHERE g.kind = 'holdings' AND g.imported_at = f.imported_at AND g.account_id IS NOT DISTINCT FROM f.account_id
$$;

-- Confirmed holdings from an import (Revolut stocks/crypto statement). A positions file is the platform's whole state:
-- what the platform had and the file doesn't list is removed, unless keep_missing (a platform with one file for stocks
-- and one for crypto). portfolio.import_check tells beforehand what would go.
-- { platform, rows: [{symbol, name, asset_class, quantity, avg_cost?, price?, currency}], files?, keep_missing? }
--   → { ok, imported, account_id, removed: [{ id, asset_id, symbol, name, asset_class, quantity, value_eur }] }
CREATE OR REPLACE FUNCTION api.f_portfolio__import_holdings(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  platform text := api.req_text(p, 'platform', 80);
  acc_id bigint;
  h jsonb;
  aid bigint;
  n int := 0;
  bad text;
  ids jsonb;
  seen bigint[] := '{}';
  removed jsonb := '[]';
BEGIN
  IF jsonb_typeof(p->'rows') <> 'array' OR jsonb_array_length(p->'rows') = 0 THEN PERFORM api.fail('no_rows'); END IF;
  -- quantity > 0, prices not negative, all within 1e12, or nothing is saved: row_invalid:<n>.
  SELECT 'row_invalid:' || min(ord) INTO bad FROM jsonb_array_elements(p->'rows') WITH ORDINALITY AS x(rw, ord)
  WHERE NOT coalesce(CASE WHEN rw->>'quantity' ~ '^[0-9]+(\.[0-9]+)?$' THEN (rw->>'quantity')::numeric > 0 AND (rw->>'quantity')::numeric <= 1e12 END, false)
    OR NOT coalesce(CASE WHEN nullif(rw->>'avg_cost', '') IS NULL THEN true WHEN rw->>'avg_cost' ~ '^[0-9]+(\.[0-9]+)?$' THEN (rw->>'avg_cost')::numeric <= 1e12 END, false)
    OR NOT coalesce(CASE WHEN nullif(rw->>'price', '') IS NULL THEN true WHEN rw->>'price' ~ '^[0-9]+(\.[0-9]+)?$' THEN (rw->>'price')::numeric <= 1e12 END, false)
  HAVING count(*) > 0;
  IF bad IS NOT NULL THEN PERFORM api.fail(bad); END IF;
  ids := api.record_import_files(p, 'holdings', platform);
  acc_id := api.import_account(platform, 'portfolio', api.tpl('portfolio.account', jsonb_build_object('platform', platform)), 'broker', 'EUR');
  UPDATE imported_files SET account_id = acc_id WHERE id IN (SELECT v::bigint FROM jsonb_each_text(ids) AS x(k, v));
  FOR h IN
    SELECT api.no_leva_holding(jsonb_build_object('asset', jsonb_build_object('symbol', x.r->>'symbol', 'name', x.r->>'name',
        'asset_class', coalesce(nullif(x.r->>'asset_class', ''), 'stock'), 'currency', x.cur, 'price_source', 'provider'),
      'quantity', x.r->'quantity', 'avg_cost', x.r->'avg_cost', 'cost_currency', CASE WHEN nullif(x.r->>'avg_cost', '') IS NOT NULL THEN x.cur END,
      'provider_price', x.r->'price', 'provider_price_currency', x.cur))
    FROM (SELECT v AS r, api.currency_code(v->>'currency', upper(coalesce(nullif(v->>'currency', ''), 'EUR'))) AS cur FROM jsonb_array_elements(p->'rows') v) x
  LOOP
    aid := api.resolve_asset(jsonb_build_object('asset', h->'asset'));
    PERFORM api.store_holding(acc_id, aid, (h->>'quantity')::numeric, nullif(h->>'avg_cost', '')::numeric, h->>'cost_currency',
      nullif(h->>'provider_price', '')::numeric, h->>'provider_price_currency', NULL, NULL, aid = ANY (seen));
    seen := seen || aid;
    n := n + 1;
  END LOOP;
  UPDATE holdings SET import_id = api.first_file_id(ids) WHERE account_id = acc_id AND asset_id = ANY (seen);
  -- A price typed by hand (assets.set_price) holds until a file brings one that has an exchange rate.
  PERFORM api.f_assets__set_price(jsonb_build_object('asset_id', a.id, 'price', h.provider_price, 'currency', h.provider_price_currency))
  FROM holdings h JOIN assets a ON a.id = h.asset_id
  WHERE h.account_id = acc_id AND a.id = ANY (seen) AND api.to_eur(h.provider_price, h.provider_price_currency) > 0 AND a.price_source = 'manual' AND a.owner_user_id = api.uid();
  IF NOT coalesce((p->>'keep_missing')::boolean, false) THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'asset_id', asset_id, 'symbol', symbol, 'name', asset_name, 'asset_class', asset_class,
      'quantity', quantity, 'value_eur', value_eur) ORDER BY value_eur DESC NULLS LAST, symbol), '[]') INTO removed
    FROM api.v_positions WHERE account_id = acc_id AND NOT (asset_id = ANY (seen));
    DELETE FROM holdings WHERE account_id = acc_id AND NOT (asset_id = ANY (seen));
  END IF;
  UPDATE connections SET last_synced_at = now(), updated_at = now() WHERE id = (SELECT connection_id FROM accounts WHERE id = acc_id);
  RETURN jsonb_build_object('ok', true, 'imported', n, 'account_id', acc_id, 'removed', removed);
END $$;

-- What portfolio.import_holdings would do with the same { platform, rows }, without saving anything:
--   → { held: positions the platform has now, positions: different assets in the file,
--       missing: [as removed above]: the positions the file doesn't list, missing_eur: their value }
CREATE OR REPLACE FUNCTION api.f_portfolio__import_check(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  held int := (SELECT count(*) FROM holdings WHERE account_id = api.import_portfolio_account(p->>'platform'));
  positions int; res jsonb;
BEGIN
  BEGIN
    res := api.f_portfolio__import_holdings(p - ARRAY['files', 'keep_missing']);
    positions := (SELECT count(*) FROM holdings WHERE account_id = (res->>'account_id')::bigint);
    RAISE EXCEPTION 'only a check' USING ERRCODE = 'KM001'; -- takes the import back; the variables keep its answer
  EXCEPTION WHEN SQLSTATE 'KM001' THEN NULL;
  END;
  RETURN jsonb_build_object('held', held, 'positions', positions, 'missing', res->'removed',
    'missing_eur', (SELECT round(coalesce(sum((m->>'value_eur')::numeric), 0), 2) FROM jsonb_array_elements(res->'removed') m));
END $$;

CREATE OR REPLACE FUNCTION api.f_portfolio__income(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  d_from date := coalesce(nullif(p->>'from', '')::date, current_date - 365);
  d_to date := coalesce(nullif(p->>'to', '')::date, current_date);
BEGIN
  RETURN (
    WITH f AS (
      SELECT ii.*, a.symbol, a.name AS asset_name, acc.name AS account_name, c.name AS platform,
        round(api.to_eur(ii.amount, ii.currency), 2) AS amount_eur
      FROM investment_income ii
      JOIN accounts acc ON acc.id = ii.account_id
      JOIN connections c ON c.id = acc.connection_id
      LEFT JOIN assets a ON a.id = ii.asset_id
      WHERE ii.paid_at BETWEEN d_from AND d_to
    )
    SELECT jsonb_build_object(
      'total_eur', (SELECT round(coalesce(sum(amount_eur), 0), 2) FROM f),
      'by_kind', coalesce((SELECT jsonb_object_agg(kind, s) FROM (SELECT kind, round(sum(amount_eur), 2) s FROM f GROUP BY 1) x), '{}'),
      'by_month', coalesce((SELECT jsonb_agg(jsonb_build_object('period', m, 'amount_eur', s) ORDER BY m) FROM (
        SELECT to_char(paid_at, 'YYYY-MM') m, round(sum(amount_eur), 2) s FROM f GROUP BY 1) x), '[]'),
      'by_asset', coalesce((SELECT jsonb_agg(jsonb_build_object('symbol', sym, 'amount_eur', s) ORDER BY s DESC) FROM (
        SELECT coalesce(symbol, '—') sym, round(sum(amount_eur), 2) s FROM f GROUP BY 1) x), '[]'),
      'items', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'paid_at', paid_at, 'amount', amount,
        'currency', currency, 'amount_eur', amount_eur, 'symbol', symbol, 'asset_name', asset_name, 'platform', platform)
        ORDER BY paid_at DESC) FROM (SELECT * FROM f ORDER BY paid_at DESC LIMIT 300) x), '[]')
    )
  );
END $$;

CREATE OR REPLACE FUNCTION api.f_assets__search(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'symbol', a.symbol, 'name', a.name, 'asset_class', a.asset_class, 'currency', a.currency,
    'price_source', a.price_source, 'price_symbol', a.price_symbol, 'unit', a.unit,
    'price', pl.price, 'price_currency', pl.currency, 'change_24h_pct', pl.change_24h_pct
  ) ORDER BY a.symbol), '[]'))
  FROM (
    SELECT * FROM assets
    WHERE coalesce(p->>'q', '') = '' OR symbol ILIKE '%' || (p->>'q') || '%' OR name ILIKE '%' || (p->>'q') || '%'
    ORDER BY symbol LIMIT 30
  ) a LEFT JOIN prices_latest pl ON pl.asset_id = a.id
$$;

CREATE OR REPLACE FUNCTION api.f_assets__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r assets; aid bigint;
BEGIN
  IF nullif(p->>'id', '') IS NULL THEN
    aid := api.resolve_asset(jsonb_build_object('asset', p));
    SELECT * INTO r FROM assets WHERE id = aid;
  ELSE
    -- Shared market assets are the same for everyone: only a private asset can be edited.
    IF EXISTS (SELECT 1 FROM assets WHERE id = (p->>'id')::bigint AND owner_user_id IS NULL) THEN PERFORM api.fail('asset_shared'); END IF;
    UPDATE assets SET
      name = coalesce(api.opt_text(p, 'name', 120), name),
      currency = CASE WHEN p ? 'currency' THEN api.currency(p, 'currency') ELSE currency END,
      price_source = coalesce(nullif(p->>'price_source', ''), price_source),
      price_symbol = CASE WHEN p ? 'price_symbol'
        THEN api.check_price_id(coalesce(nullif(p->>'price_source', ''), price_source), api.opt_text(p, 'price_symbol', 60)) ELSE price_symbol END,
      isin = CASE WHEN p ? 'isin' THEN api.opt_text(p, 'isin', 20) ELSE isin END
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('asset_not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_assets__set_price(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE aid bigint := (p->>'asset_id')::bigint; pr numeric := api.check_amount(api.req_num(p, 'price')); cur text := api.currency(p, 'currency');
BEGIN
  -- Manual prices only on the user's own private assets (a shared asset's price is everyone's).
  IF NOT EXISTS (SELECT 1 FROM assets WHERE id = aid) THEN PERFORM api.fail('asset_not_found'); END IF;
  IF NOT EXISTS (SELECT 1 FROM assets WHERE id = aid AND owner_user_id = api.uid()) THEN PERFORM api.fail('asset_shared'); END IF;
  INSERT INTO prices_latest (asset_id, price, currency, source, updated_at) VALUES (aid, pr, cur, 'manual', now())
  ON CONFLICT (asset_id) DO UPDATE SET price = EXCLUDED.price, currency = EXCLUDED.currency, source = 'manual', updated_at = now();
  INSERT INTO price_history (asset_id, day, close, currency) VALUES (aid, current_date, pr, cur)
  ON CONFLICT (asset_id, day) DO UPDATE SET close = EXCLUDED.close, currency = EXCLUDED.currency;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- purchases (bought lots that add to a manual holding)

-- The owner's manual holdings account ("Ръчни активи").
CREATE OR REPLACE FUNCTION api.manual_assets_account() RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT a.id FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE c.provider = 'manual' AND a.external_id = 'assets'
$$;

-- Adds (sign 1) or takes back (sign -1) one bought lot on the manual holding of an asset. The average
-- cost is weighted by quantity; when the currencies differ, both sides move to EUR. An unknown
-- earlier cost stays unknown.
CREATE OR REPLACE FUNCTION api.apply_purchase(aid bigint, qty numeric, total numeric, cur text, sign int) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE acc bigint := api.manual_assets_account(); h holdings; q numeric; cc text; cost_old numeric; cost_new numeric;
BEGIN
  IF acc IS NULL THEN PERFORM api.fail('manual_account_missing'); END IF;
  SELECT * INTO h FROM holdings WHERE account_id = acc AND asset_id = aid FOR UPDATE;
  IF h.id IS NULL THEN
    IF sign > 0 THEN
      INSERT INTO holdings (account_id, asset_id, quantity, avg_cost, cost_currency) VALUES (acc, aid, qty, round(total / qty, 8), upper(cur));
    END IF;
    RETURN;
  END IF;
  q := h.quantity + sign * qty;
  IF q <= 0 THEN
    DELETE FROM holdings WHERE id = h.id;
    RETURN;
  END IF;
  cc := upper(coalesce(h.cost_currency, cur));
  IF cc = upper(cur) THEN cost_new := total; ELSE cc := 'EUR'; cost_new := api.to_eur(total, cur); END IF;
  cost_old := CASE WHEN h.avg_cost IS NULL THEN NULL
    WHEN upper(coalesce(h.cost_currency, cc)) = cc THEN h.avg_cost * h.quantity
    ELSE api.to_eur(h.avg_cost * h.quantity, h.cost_currency) END;
  UPDATE holdings SET quantity = q,
    avg_cost = CASE WHEN cost_old IS NULL OR cost_new IS NULL THEN avg_cost ELSE round(greatest(cost_old + sign * cost_new, 0) / q, 8) END,
    cost_currency = CASE WHEN cost_old IS NULL OR cost_new IS NULL THEN cost_currency ELSE cc END,
    updated_at = now()
  WHERE id = h.id;
END $$;

-- Records one bought lot: stores it, adds it to the holding and ticks off that month of the recurring
-- investment (rid, or the active one for the same asset, the same platform first). A month ticked by
-- hand gets the document's real price instead (its estimated lot is taken back). A second document in
-- an already covered month stays a separate lot. Returns the purchase id, or NULL for a duplicate
-- document line (same platform, ref and line).
CREATE OR REPLACE FUNCTION api.record_purchase(aid bigint, plat text, pref text, pline int, bought date, qty numeric, tot numeric, cur text, rid bigint DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE pid bigint; ri recurring_investments; lg recurring_investment_log; old purchases; per text := to_char(bought, 'YYYY-MM');
  -- rid is passed only by recurring.mark_done; rows without an order number were typed in by hand.
  src text := CASE WHEN rid IS NOT NULL THEN 'tick' WHEN pref IS NOT NULL THEN 'document' ELSE 'manual' END;
BEGIN
  IF pref IS NOT NULL AND EXISTS (SELECT 1 FROM purchases WHERE lower(platform) = lower(plat) AND ref = pref AND line = pline) THEN
    RETURN NULL;
  END IF;
  IF rid IS NOT NULL THEN
    SELECT * INTO ri FROM recurring_investments WHERE id = rid;
  ELSE
    SELECT * INTO ri FROM recurring_investments WHERE asset_id = aid AND is_active
    ORDER BY (lower(platform) = lower(plat)) DESC, (quantity IS NOT NULL) DESC, id LIMIT 1;
  END IF;
  INSERT INTO purchases (asset_id, platform, ref, line, bought_at, quantity, total, currency, recurring_investment_id, source)
  VALUES (aid, plat, pref, pline, bought, qty, tot, upper(cur), ri.id, src) RETURNING id INTO pid;
  PERFORM api.apply_purchase(aid, qty, tot, cur, 1);

  IF ri.id IS NOT NULL THEN
    SELECT * INTO lg FROM recurring_investment_log WHERE recurring_investment_id = ri.id AND period = per;
    IF lg.id IS NULL THEN
      INSERT INTO recurring_investment_log (recurring_investment_id, period, amount, quantity, purchase_id, done_at)
      VALUES (ri.id, per, api.amount_in(tot, cur, ri.currency), qty, pid, bought);
    ELSE
      SELECT * INTO old FROM purchases WHERE id = lg.purchase_id;
      IF old.id IS NULL OR old.source = 'tick' THEN
        IF old.id IS NOT NULL THEN PERFORM api.remove_purchase(old.id); END IF;
        UPDATE recurring_investment_log SET amount = api.amount_in(tot, cur, ri.currency), quantity = qty, purchase_id = pid, done_at = bought
        WHERE id = lg.id;
      ELSE
        UPDATE purchases SET recurring_investment_id = NULL WHERE id = pid;
      END IF;
    END IF;
  END IF;
  RETURN pid;
END $$;

-- Takes one lot back off its holding and deletes it.
CREATE OR REPLACE FUNCTION api.remove_purchase(pid bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE pu purchases;
BEGIN
  SELECT * INTO pu FROM purchases WHERE id = pid;
  IF pu.id IS NULL THEN RETURN; END IF;
  PERFORM api.apply_purchase(pu.asset_id, pu.quantity, pu.total, pu.currency, -1);
  DELETE FROM purchases WHERE id = pid;
END $$;

-- A YYYY-MM-DD date, or NULL when it is not a real date.
CREATE OR REPLACE FUNCTION api.try_date(v text) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RETURN NULL; END IF;
  RETURN v::date;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

-- Records the files a confirmed import came from: { files: [{sha256, name, rows}] }. A file imported
-- before fails the whole save with file_already_imported:<name>, so nothing is stored twice.
-- → { "<sha256>": <imported_files.id> }, so every row the import adds can point at its file (imports.undo).
DROP FUNCTION IF EXISTS api.record_import_files(jsonb, text, text);
CREATE FUNCTION api.record_import_files(p jsonb, k text, plat text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE f jsonb; h text; prev imported_files; fid bigint; ids jsonb := '{}';
BEGIN
  IF jsonb_typeof(p->'files') <> 'array' THEN RETURN ids; END IF;
  FOR f IN SELECT * FROM jsonb_array_elements(p->'files') LOOP
    h := lower(coalesce(f->>'sha256', ''));
    IF h !~ '^[0-9a-f]{64}$' THEN PERFORM api.fail('invalid_file_hash'); END IF;
    SELECT * INTO prev FROM imported_files WHERE sha256 = h;
    IF prev.id IS NOT NULL THEN PERFORM api.fail('file_already_imported:' || left(coalesce(f->>'name', prev.file_name), 120)); END IF;
    INSERT INTO imported_files (sha256, kind, platform, file_name, rows)
    VALUES (h, k, plat, left(coalesce(nullif(f->>'name', ''), 'file'), 200), coalesce(nullif(f->>'rows', '')::int, 0))
    RETURNING id INTO fid;
    ids := ids || jsonb_build_object(h, fid);
  END LOOP;
  RETURN ids;
END $$;

-- The first file id of record_import_files' answer (a statement import has one file), or NULL.
CREATE OR REPLACE FUNCTION api.first_file_id(ids jsonb) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$ SELECT min(v::bigint) FROM jsonb_each_text(coalesce(ids, '{}')) AS x(k, v) $$;

-- Deletes transactions and unlinks what pointed at them: the other side of a linked transfer loses its
-- transfer category (it is no longer a pair), then the category rules run again. → how many were deleted.
CREATE OR REPLACE FUNCTION api.drop_transactions(ids bigint[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE n int; peers bigint[];
BEGIN
  IF coalesce(cardinality(ids), 0) = 0 THEN RETURN 0; END IF;
  WITH freed AS (
    UPDATE transactions SET transfer_peer_id = NULL, category_id = NULL, category_source = NULL
    WHERE transfer_peer_id = ANY(ids) AND NOT (id = ANY(ids)) RETURNING id
  ) SELECT coalesce(array_agg(id), '{}') INTO peers FROM freed;
  DELETE FROM transactions WHERE id = ANY(ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM api.apply_category_rules(peers);
  RETURN n;
END $$;

-- An imported account that holds nothing any more (no transactions, positions or files) is removed, and
-- its bank when no account is left; one the user added by hand (accounts.add) stays. → true when it was removed.
CREATE OR REPLACE FUNCTION api.drop_empty_import_account(p_acc bigint) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a accounts;
BEGIN
  SELECT a2.* INTO a FROM accounts a2 JOIN connections c ON c.id = a2.connection_id
  WHERE a2.id = p_acc AND c.provider = 'import' AND a2.external_id NOT LIKE 'own-%';
  IF a.id IS NULL OR EXISTS (SELECT 1 FROM transactions WHERE account_id = a.id) OR EXISTS (SELECT 1 FROM holdings WHERE account_id = a.id)
     OR EXISTS (SELECT 1 FROM imported_files WHERE account_id = a.id) THEN
    RETURN false;
  END IF;
  DELETE FROM accounts WHERE id = a.id;
  DELETE FROM connections c WHERE c.id = a.connection_id AND NOT EXISTS (SELECT 1 FROM accounts x WHERE x.connection_id = c.id);
  RETURN true;
END $$;

-- The positions account of an imported platform (portfolio.import_holdings), or NULL.
CREATE OR REPLACE FUNCTION api.import_portfolio_account(plat text) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT a.id FROM accounts a JOIN connections c ON c.id = a.connection_id
  WHERE c.provider = 'import' AND a.external_id = 'portfolio'
    AND c.external_id = btrim(regexp_replace(lower(coalesce(plat, '')), '[^a-z0-9а-я]+', '-', 'g'), '-')
$$;

-- What an import added and still holds (27.11.2026), for imports.undo and the Import page's history:
--   transactions and purchases: the rows that point at the file (kontomate-schema.sql links the ones from before the link);
--   holdings: the platform's positions, only while this is its latest positions file (each one replaces them).
CREATE OR REPLACE FUNCTION api.import_rows(f imported_files, OUT tx bigint[], OUT lots bigint[], OUT acc bigint, OUT positions int)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  tx := '{}'; lots := '{}'; positions := 0; acc := f.account_id;
  IF f.kind = 'transactions' THEN
    tx := ARRAY(SELECT t.id FROM transactions t WHERE t.import_id = f.id);
  ELSIF f.kind = 'purchases' THEN
    lots := ARRAY(SELECT pu.id FROM purchases pu WHERE pu.import_id = f.id);
  ELSE
    acc := coalesce(f.account_id, api.import_portfolio_account(f.platform));
    positions := cardinality(api.file_holdings(f));
  END IF;
END $$;

-- Undo an import (27.11.2026): { id, dry_run? }. Removes exactly what that file added (its transactions, its
-- purchase lots, or the positions that still come from it), then the file, so it can be
-- imported again. Transactions another file has too stay and belong to that one (kept). An imported account left empty
-- goes too. dry_run only counts, for the confirmation. → { transactions, purchases, positions, kept, account_removed }
CREATE OR REPLACE FUNCTION api.f_imports__undo(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  f imported_files; r record; pid bigint; acc bigint; removed boolean := false;
  dry boolean := coalesce((p->>'dry_run')::boolean, false);
  accs bigint[]; kept bigint[];
BEGIN
  SELECT * INTO f FROM imported_files WHERE id = api.req_num(p, 'id')::bigint FOR UPDATE;
  IF f.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  SELECT * INTO r FROM api.import_rows(f);
  kept := ARRAY(SELECT t.id FROM transactions t WHERE t.id = ANY(r.tx) AND EXISTS (SELECT 1 FROM imported_files g WHERE g.id = ANY(t.also_in) AND g.id <> f.id));
  r.tx := ARRAY(SELECT unnest(r.tx) EXCEPT SELECT unnest(kept));
  IF dry THEN
    RETURN jsonb_build_object('ok', true, 'dry_run', true, 'file_name', f.file_name, 'kind', f.kind,
      'transactions', cardinality(r.tx), 'purchases', cardinality(r.lots), 'positions', r.positions, 'kept', cardinality(kept));
  END IF;
  UPDATE transactions t SET import_id = (SELECT min(g.id) FROM imported_files g WHERE g.id = ANY(t.also_in) AND g.id <> f.id) WHERE t.id = ANY(kept);
  accs := ARRAY(SELECT DISTINCT account_id FROM transactions WHERE id = ANY(r.tx));
  PERFORM api.drop_transactions(r.tx);
  FOREACH pid IN ARRAY r.lots LOOP
    DELETE FROM recurring_investment_log WHERE purchase_id = pid;
    PERFORM api.remove_purchase(pid);
  END LOOP;
  DELETE FROM holdings WHERE id = ANY (api.file_holdings(f));
  DELETE FROM imported_files WHERE id = f.id;
  FOREACH acc IN ARRAY accs || CASE WHEN r.acc IS NULL THEN '{}'::bigint[] ELSE ARRAY[r.acc] END LOOP
    -- The balances written since then counted this file. Rolled again from the balance known before it; when the
    -- only one was the file's, the account has no balance any more.
    IF f.closing_date IS NOT NULL OR (SELECT k.day FROM api.anchor(acc) k) IS NOT NULL THEN
      DELETE FROM balance_snapshots WHERE account_id = acc AND as_of >= f.imported_at::date;
    END IF;
    PERFORM api.roll_balance(acc);
    removed := api.drop_empty_import_account(acc) OR removed;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'transactions', cardinality(r.tx), 'purchases', cardinality(r.lots),
    'positions', r.positions, 'kept', cardinality(kept), 'account_removed', removed);
END $$;

-- Delete an imported account or platform with everything it holds (27.11.2026): { id, dry_run? }. Only an
-- account that came from imports (bank, card or a platform's positions); its transactions, positions and
-- imported files go, and its bank when no account is left. dry_run only counts.
-- → { transactions, positions, files }
CREATE OR REPLACE FUNCTION api.f_accounts__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  a accounts; conn connections;
  dry boolean := coalesce((p->>'dry_run')::boolean, false);
  tx bigint[]; npos int; nfiles int;
BEGIN
  SELECT a2.* INTO a FROM accounts a2 JOIN connections c ON c.id = a2.connection_id
  WHERE a2.id = api.req_num(p, 'id')::bigint AND c.provider = 'import' FOR UPDATE OF a2;
  IF a.id IS NULL THEN PERFORM api.fail('import_account_only'); END IF;
  SELECT * INTO conn FROM connections WHERE id = a.connection_id;
  tx := ARRAY(SELECT id FROM transactions WHERE account_id = a.id);
  npos := (SELECT count(*) FROM holdings WHERE account_id = a.id);
  -- Files of this account, plus older ones that only name the platform (from before files kept the account).
  nfiles := (SELECT count(*) FROM imported_files f WHERE f.account_id = a.id
    OR (f.account_id IS NULL AND f.kind = 'holdings' AND a.external_id = 'portfolio' AND api.import_portfolio_account(f.platform) = a.id));
  IF dry THEN
    RETURN jsonb_build_object('ok', true, 'dry_run', true, 'transactions', cardinality(tx), 'positions', npos, 'files', nfiles);
  END IF;
  DELETE FROM imported_files f WHERE f.account_id = a.id
    OR (f.account_id IS NULL AND f.kind = 'holdings' AND a.external_id = 'portfolio' AND api.import_portfolio_account(f.platform) = a.id);
  PERFORM api.drop_transactions(tx);
  DELETE FROM accounts WHERE id = a.id;
  IF NOT EXISTS (SELECT 1 FROM accounts x WHERE x.connection_id = conn.id) THEN
    -- The bank is gone: older statement files that only name it (no account) go with it.
    DELETE FROM imported_files f WHERE f.account_id IS NULL AND f.kind = 'transactions' AND lower(f.platform) = lower(conn.name);
    DELETE FROM connections WHERE id = conn.id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'transactions', cardinality(tx), 'positions', npos, 'files', nfiles);
END $$;

-- The Import page (27.11.2026), grouped by where imports go:
--   accounts:  imported bank and card accounts with balance, transactions and their first and last date;
--   platforms: imported positions per platform with their count, value and last import;
--   purchases: purchase lots per platform from documents;
--   history:   the latest 50 files with what each still holds (added) and the account it went to.
CREATE OR REPLACE FUNCTION api.f_imports__overview(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'accounts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'bank', c.name, 'name', a.name, 'kind', a.kind, 'currency', a.currency, 'iban', a.iban,
        'balance', b.amount, 'balance_as_of', b.as_of, 'anchor_date', (SELECT k.day FROM api.anchor(a.id) k),
        'transactions', (SELECT count(*) FROM transactions t WHERE t.account_id = a.id),
        'first_date', (SELECT min(booked_at) FROM transactions t WHERE t.account_id = a.id),
        'last_date', (SELECT max(booked_at) FROM transactions t WHERE t.account_id = a.id),
        'files', (SELECT count(*) FROM imported_files f WHERE f.account_id = a.id)
      ) ORDER BY lower(c.name), lower(a.name), a.id)
      FROM accounts a JOIN connections c ON c.id = a.connection_id
      LEFT JOIN api.v_balances b ON b.account_id = a.id
      WHERE c.provider = 'import' AND a.kind IN ('bank', 'credit_card')), '[]'),
    'platforms', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'platform', c.name, 'name', a.name, 'portfolio', a.external_id = 'portfolio',
        'positions', (SELECT count(*) FROM holdings h WHERE h.account_id = a.id),
        'value_eur', (SELECT round(sum(v.value_eur), 2) FROM api.v_positions v WHERE v.account_id = a.id),
        'imported_at', (SELECT max(f.imported_at) FROM imported_files f WHERE f.kind = 'holdings'
          AND coalesce(f.account_id, api.import_portfolio_account(f.platform)) = a.id)
      ) ORDER BY lower(c.name), a.external_id <> 'portfolio', lower(a.name))
      FROM accounts a JOIN connections c ON c.id = a.connection_id
      WHERE c.provider = 'import' AND (a.external_id = 'portfolio' OR a.kind IN ('broker', 'exchange'))), '[]'),
    'purchases', coalesce((
      SELECT jsonb_agg(jsonb_build_object('platform', x.platform, 'lots', x.lots, 'last_bought', x.last_bought,
        'total_eur', x.total_eur) ORDER BY lower(x.platform))
      FROM (SELECT min(pu.platform) AS platform, count(*) AS lots, max(pu.bought_at) AS last_bought,
              round(sum(api.to_eur(pu.total, pu.currency)), 2) AS total_eur
            FROM purchases pu WHERE pu.source = 'document' GROUP BY lower(pu.platform)) x), '[]'),
    'history', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', f.id, 'kind', f.kind, 'platform', f.platform, 'file_name', f.file_name, 'rows', f.rows,
        'imported_at', f.imported_at, 'period_from', f.period_from, 'period_to', f.period_to,
        'account_id', r.acc, 'account_name', acc.name,
        'added', CASE f.kind WHEN 'transactions' THEN cardinality(r.tx) WHEN 'purchases' THEN cardinality(r.lots) ELSE r.positions END
      ) ORDER BY f.imported_at DESC, f.id DESC)
      FROM imported_files f
      CROSS JOIN LATERAL api.import_rows(f) r
      LEFT JOIN accounts acc ON acc.id = r.acc
      WHERE f.id IN (SELECT id FROM imported_files ORDER BY imported_at DESC, id DESC LIMIT 50)), '[]')
  )
$$;

-- Imported files a page at a time (Import page, 02.12.2026): { kind?, q?, page? } → { items, total, page, pages }.
-- kind: holdings | transactions | purchases; q matches the file name, platform or account name (case-insensitive);
-- 10 a page, newest first. Items have the same shape as imports.overview's history.
CREATE OR REPLACE FUNCTION api.f_imports__files(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  k text := nullif(p->>'kind', '');
  q text := lower(left(btrim(coalesce(p->>'q', '')), 100));
  size constant int := 10;
  pg int;
  res jsonb;
BEGIN
  IF k IS NOT NULL AND k NOT IN ('holdings', 'transactions', 'purchases') THEN PERFORM api.fail('invalid_input'); END IF;
  pg := CASE WHEN jsonb_typeof(p->'page') = 'number' THEN greatest(1, least((p->>'page')::numeric, 100000)::int) ELSE 1 END;
  WITH hit AS (
    SELECT f.id, f.kind, f.platform, f.file_name, f.rows, f.imported_at, f.period_from, f.period_to
    FROM imported_files f LEFT JOIN accounts a ON a.id = f.account_id
    WHERE (k IS NULL OR f.kind = k)
      AND (q = '' OR position(q IN lower(coalesce(f.file_name, '') || ' ' || coalesce(f.platform, '') || ' ' || coalesce(a.name, ''))) > 0)
    ORDER BY f.imported_at DESC, f.id DESC LIMIT size OFFSET (pg - 1) * size
  )
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
        'id', f.id, 'kind', f.kind, 'platform', f.platform, 'file_name', f.file_name, 'rows', f.rows,
        'imported_at', f.imported_at, 'period_from', f.period_from, 'period_to', f.period_to,
        'account_id', r.acc, 'account_name', acc.name,
        'added', CASE f.kind WHEN 'transactions' THEN cardinality(r.tx) WHEN 'purchases' THEN cardinality(r.lots) ELSE r.positions END
      ) ORDER BY f.imported_at DESC, f.id DESC), '[]'))
  INTO res
  FROM hit f
  CROSS JOIN LATERAL api.import_rows((SELECT x FROM imported_files x WHERE x.id = f.id)) r
  LEFT JOIN accounts acc ON acc.id = r.acc;
  -- A page past the end has no row to carry the count: count again.
  RETURN res || (SELECT jsonb_build_object('total', c, 'page', pg, 'pages', greatest(1, ceil(c / size::numeric)::int))
    FROM (SELECT count(*) AS c FROM imported_files f LEFT JOIN accounts a ON a.id = f.account_id
          WHERE (k IS NULL OR f.kind = k)
            AND (q = '' OR position(q IN lower(coalesce(f.file_name, '') || ' ' || coalesce(f.platform, '') || ' ' || coalesce(a.name, ''))) > 0)) t);
END $$;

-- Which of these files were imported already: { hashes: [sha256] } → { items: [{sha256, file_name, kind, imported_at}] }.
-- The Import page asks before reading a file, so a duplicate costs no AI call.
CREATE OR REPLACE FUNCTION api.f_imports__check(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'sha256', f.sha256, 'file_name', f.file_name, 'kind', f.kind, 'platform', f.platform, 'imported_at', f.imported_at)), '[]'))
  FROM imported_files f
  WHERE f.sha256 IN (SELECT lower(jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'hashes') = 'array' THEN p->'hashes' ELSE '[]' END)))
$$;

-- The latest imported files (Import page), newest first.
CREATE OR REPLACE FUNCTION api.f_imports__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(to_jsonb(x) - 'sha256' ORDER BY x.imported_at DESC), '[]'))
  FROM (SELECT * FROM imported_files ORDER BY imported_at DESC LIMIT 50) x
$$;

-- Forgets that a file was imported, so it can be imported again. Its data stays (older clients; the Import
-- page uses imports.undo since 27.11.2026, which removes what the file added).
CREATE OR REPLACE FUNCTION api.f_imports__forget(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM imported_files WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Confirmed purchase documents (Tavex orders, invoices) from the Import page:
-- { platform, rows: [{date, ref?, line?, symbol, name?, asset_class, quantity, unit_price?, total?, currency?,
--   file_sha256?}], files } — file_sha256 says which file a row came from, so imports.undo removes its lots.
CREATE OR REPLACE FUNCTION api.f_portfolio__record_purchases(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  plat text := api.req_text(p, 'platform', 80);
  r jsonb; i int := 0; aid bigint; qty numeric; price numeric; tot numeric; cur text; d date; pid bigint;
  added int := 0; skipped int := 0; months jsonb := '[]';
  num text := '^-?[0-9]+(\.[0-9]+)?$';
  ids jsonb;
BEGIN
  IF jsonb_typeof(p->'rows') <> 'array' OR jsonb_array_length(p->'rows') = 0 THEN PERFORM api.fail('no_rows'); END IF;
  ids := api.record_import_files(p, 'purchases', plat);
  FOR r IN SELECT * FROM jsonb_array_elements(p->'rows') LOOP
    i := i + 1;
    qty := CASE WHEN r->>'quantity' ~ num THEN (r->>'quantity')::numeric END;
    price := CASE WHEN r->>'unit_price' ~ num THEN (r->>'unit_price')::numeric END;
    tot := coalesce(CASE WHEN r->>'total' ~ num THEN (r->>'total')::numeric END, round(price * qty, 2));
    d := api.try_date(r->>'date');
    IF qty IS NULL OR qty <= 0 OR qty > 1e12 OR tot IS NULL OR tot < 0 OR tot > 1e12 OR d IS NULL
       OR d NOT BETWEEN DATE '1900-01-01' AND DATE '2100-12-31' OR coalesce(trim(r->>'symbol'), '') = '' THEN
      PERFORM api.fail('purchase_row_invalid:' || i);
    END IF;
    cur := api.currency_code(r->>'currency', upper(coalesce(nullif(r->>'currency', ''), 'EUR')));
    tot := api.no_leva(tot, cur);
    cur := api.no_leva(cur);
    aid := api.resolve_asset(jsonb_build_object('asset', jsonb_build_object(
      'symbol', r->>'symbol', 'name', r->>'name', 'asset_class', coalesce(nullif(r->>'asset_class', ''), 'other'), 'currency', cur)));
    pid := api.record_purchase(aid, plat, nullif(trim(r->>'ref'), ''), coalesce(nullif(r->>'line', '')::int, 1), d, qty, tot, cur);
    IF pid IS NULL THEN
      skipped := skipped + 1;
    ELSE
      UPDATE purchases SET import_id = coalesce((ids->>lower(coalesce(r->>'file_sha256', '')))::bigint,
        CASE WHEN (SELECT count(*) FROM jsonb_object_keys(ids)) = 1 THEN api.first_file_id(ids) END) WHERE id = pid;
      added := added + 1;
      months := months || coalesce((SELECT jsonb_build_array(jsonb_build_object('name', ri.name, 'period', to_char(d, 'YYYY-MM')))
        FROM purchases pu JOIN recurring_investments ri ON ri.id = pu.recurring_investment_id WHERE pu.id = pid), '[]');
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'added', added, 'skipped', skipped, 'months', months);
END $$;

-- Deletes one lot and takes its quantity back off the holding; its month becomes un-ticked.
CREATE OR REPLACE FUNCTION api.f_portfolio__delete_purchase(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE pid bigint := api.req_num(p, 'id')::bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM purchases WHERE id = pid) THEN PERFORM api.fail('not_found'); END IF;
  DELETE FROM recurring_investment_log WHERE purchase_id = pid;
  PERFORM api.remove_purchase(pid);
  RETURN jsonb_build_object('ok', true);
END $$;

-- Purchases of one asset (or all), newest first.
CREATE OR REPLACE FUNCTION api.f_portfolio__purchases(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', pu.id, 'asset_id', pu.asset_id, 'symbol', a.symbol, 'name', a.name, 'unit', a.unit, 'platform', pu.platform,
    'ref', pu.ref, 'bought_at', pu.bought_at, 'quantity', pu.quantity, 'total', pu.total, 'currency', pu.currency, 'source', pu.source,
    'unit_price', round(pu.total / pu.quantity, 4)
  ) ORDER BY pu.bought_at DESC, pu.id DESC), '[]'))
  FROM purchases pu JOIN assets a ON a.id = pu.asset_id
  WHERE nullif(p->>'asset_id', '') IS NULL OR pu.asset_id = (p->>'asset_id')::bigint
$$;

-- ===========================================================================
-- recurring.* (recurring investments)
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_recurring__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'period', api.current_period(),
    'items', coalesce(jsonb_agg(jsonb_build_object(
      'id', ri.id, 'name', ri.name, 'platform', ri.platform, 'amount', ri.amount, 'currency', ri.currency,
      'quantity', ri.quantity, 'asset_unit', a.unit, 'estimated_amount', api.recurring_amount(ri),
      'day_of_month', ri.day_of_month, 'remind_days_before', ri.remind_days_before, 'remind_countdown', ri.remind_countdown, 'is_active', ri.is_active,
      'note', ri.note, 'asset_id', ri.asset_id, 'asset_symbol', a.symbol, 'asset_name', a.name,
      'due_date', make_date(extract(year FROM current_date)::int, extract(month FROM current_date)::int, ri.day_of_month),
      'done_this_month', l.id IS NOT NULL, 'done_at', l.done_at, 'done_amount', l.amount, 'done_quantity', l.quantity,
      'done_from_document', EXISTS (SELECT 1 FROM purchases pu WHERE pu.id = l.purchase_id AND pu.source <> 'tick'),
      'history', coalesce((SELECT jsonb_agg(jsonb_build_object('period', h.period, 'amount', h.amount, 'quantity', h.quantity, 'done_at', h.done_at) ORDER BY h.period DESC)
        FROM (SELECT * FROM recurring_investment_log WHERE recurring_investment_id = ri.id ORDER BY period DESC LIMIT 12) h), '[]'),
      'total_invested', (SELECT coalesce(sum(amount), 0) FROM recurring_investment_log WHERE recurring_investment_id = ri.id),
      'total_quantity', (SELECT sum(quantity) FROM recurring_investment_log WHERE recurring_investment_id = ri.id)
    ) ORDER BY ri.is_active DESC, ri.day_of_month), '[]')
  )
  FROM recurring_investments ri
  LEFT JOIN assets a ON a.id = ri.asset_id
  LEFT JOIN recurring_investment_log l ON l.recurring_investment_id = ri.id AND l.period = api.current_period()
$$;

CREATE OR REPLACE FUNCTION api.f_recurring__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r recurring_investments; dom int := (api.req_num(p, 'day_of_month'))::int; rid bigint := nullif(p->>'id', '')::bigint;
  cur text := api.currency(p, 'currency'); was text;
  amt numeric := CASE WHEN nullif(p->>'amount', '') IS NULL THEN NULL ELSE api.req_num(p, 'amount') END;
  qty numeric := CASE WHEN nullif(p->>'quantity', '') IS NULL THEN NULL ELSE api.req_num(p, 'quantity') END;
BEGIN
  IF dom NOT BETWEEN 1 AND 28 THEN PERFORM api.fail('day_range'); END IF;
  -- Either a fixed amount, or a fixed quantity of an asset (1 g of gold) whose cost follows the price.
  IF amt IS NULL AND qty IS NULL THEN PERFORM api.fail('amount_or_quantity'); END IF;
  IF coalesce(amt, 1) <= 0 OR coalesce(qty, 1) <= 0 THEN PERFORM api.fail('positive_number'); END IF;
  PERFORM api.check_amount(amt), api.check_quantity(qty);
  IF qty IS NOT NULL AND nullif(p->>'asset_id', '') IS NULL THEN PERFORM api.fail('quantity_needs_asset'); END IF;
  PERFORM api.check_asset(nullif(p->>'asset_id', '')::bigint); -- not another user's private asset
  IF qty IS NOT NULL THEN amt := NULL; END IF;
  IF rid IS NULL THEN
    INSERT INTO recurring_investments (name, asset_id, platform, amount, quantity, currency, day_of_month, remind_days_before, remind_countdown, is_active, note)
    VALUES (api.req_text(p, 'name', 100), nullif(p->>'asset_id', '')::bigint, api.req_text(p, 'platform', 60), amt, qty,
      cur, dom, coalesce((p->>'remind_days_before')::int, 1), coalesce((p->>'remind_countdown')::boolean, false),
      coalesce((p->>'is_active')::boolean, true), api.opt_text(p, 'note'))
    RETURNING * INTO r;
  ELSE
    -- What was paid so far has no currency of its own: it is converted, so 100 leva never become 100 euros.
    SELECT x.currency INTO was FROM recurring_investments x WHERE x.id = rid;
    IF was <> cur AND EXISTS (SELECT 1 FROM recurring_investment_log WHERE recurring_investment_id = rid) THEN
      IF api.amount_in(1, was, cur) IS NULL THEN PERFORM api.fail('invalid_currency:' || CASE WHEN api.to_eur(1, was) IS NULL THEN was ELSE cur END); END IF;
      UPDATE recurring_investment_log SET amount = api.amount_in(amount, was, cur) WHERE recurring_investment_id = rid;
    END IF;
    UPDATE recurring_investments SET name = api.req_text(p, 'name', 100), asset_id = nullif(p->>'asset_id', '')::bigint,
      platform = api.req_text(p, 'platform', 60), amount = amt, quantity = qty, currency = cur,
      day_of_month = dom, remind_days_before = coalesce((p->>'remind_days_before')::int, remind_days_before),
      remind_countdown = coalesce((p->>'remind_countdown')::boolean, remind_countdown),
      is_active = coalesce((p->>'is_active')::boolean, is_active), note = api.opt_text(p, 'note')
    WHERE id = rid RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_recurring__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM recurring_investments WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Ticks off a month. { id, period?, amount? (what was actually paid), quantity? }
-- A quantity-based investment (1 g of gold) also adds that quantity to the holding at the amount paid
-- (default: the estimate). A month already covered by a purchase document is left as it is.
CREATE OR REPLACE FUNCTION api.f_recurring__mark_done(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE ri recurring_investments; per text := coalesce(nullif(p->>'period', ''), api.current_period());
  amt numeric; qty numeric; d date;
BEGIN
  SELECT * INTO ri FROM recurring_investments WHERE id = (p->>'id')::bigint;
  IF ri.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  PERFORM api.month_start(per);
  IF EXISTS (SELECT 1 FROM recurring_investment_log l JOIN purchases pu ON pu.id = l.purchase_id
             WHERE l.recurring_investment_id = ri.id AND l.period = per AND pu.source <> 'tick') THEN
    RETURN jsonb_build_object('ok', true, 'from_document', true);
  END IF;
  amt := coalesce(CASE WHEN nullif(p->>'amount', '') IS NULL THEN NULL ELSE api.req_num(p, 'amount') END, api.recurring_amount(ri));
  IF amt IS NULL OR amt < 0 THEN PERFORM api.fail('amount_unknown'); END IF;
  PERFORM api.check_amount(amt), api.check_quantity(api.opt_num(p, 'quantity'));
  PERFORM api.f_recurring__undo(jsonb_build_object('id', ri.id, 'period', per));
  IF ri.quantity IS NOT NULL AND ri.asset_id IS NOT NULL THEN
    qty := coalesce(CASE WHEN nullif(p->>'quantity', '') IS NULL THEN NULL ELSE api.req_num(p, 'quantity') END, ri.quantity);
    d := CASE WHEN per = api.current_period() THEN current_date ELSE api.month_start(per) + (ri.day_of_month - 1) END;
    PERFORM api.record_purchase(ri.asset_id, ri.platform, NULL, 1, d, qty, amt, ri.currency, ri.id);
  ELSE
    INSERT INTO recurring_investment_log (recurring_investment_id, period, amount) VALUES (ri.id, per, amt);
  END IF;
  RETURN jsonb_build_object('ok', true, 'amount', amt, 'quantity', qty);
END $$;

-- Un-ticks a month. A lot added by "done" is taken back; a lot from a purchase document or typed in by
-- hand stays (it is a real purchase) and is only unlinked from the month.
CREATE OR REPLACE FUNCTION api.f_recurring__undo(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE lg recurring_investment_log;
BEGIN
  SELECT * INTO lg FROM recurring_investment_log WHERE recurring_investment_id = (p->>'id')::bigint
    AND period = coalesce(nullif(p->>'period', ''), api.current_period());
  IF lg.id IS NULL THEN RETURN jsonb_build_object('ok', true); END IF;
  DELETE FROM recurring_investment_log WHERE id = lg.id;
  IF lg.purchase_id IS NOT NULL THEN
    IF (SELECT source FROM purchases WHERE id = lg.purchase_id) = 'tick' THEN
      PERFORM api.remove_purchase(lg.purchase_id);
    ELSE
      UPDATE purchases SET recurring_investment_id = NULL WHERE id = lg.purchase_id;
    END IF;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- vehicles.* (the Car section)
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.vehicle_kind(p jsonb, k text DEFAULT 'kind') RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF coalesce(p->>k, '') NOT IN ('fuel', 'insurance', 'casco', 'vignette', 'tires', 'service', 'repair', 'inspection', 'tax', 'parking', 'wash', 'fine', 'other') THEN PERFORM api.fail('invalid_car_cost_kind'); END IF;
  RETURN p->>k;
END $$;

-- The car bank payments go to: the default one, else the oldest active one.
CREATE OR REPLACE FUNCTION api.default_vehicle() RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT id FROM vehicles WHERE is_active ORDER BY is_default DESC, id LIMIT 1
$$;

-- A reminder's next date, so many months on, on the day it was set for: the 31st is the 28th in February, then the 31st again.
CREATE OR REPLACE FUNCTION api.next_due(due date, months int, due_day int) RETURNS date
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN months IS NULL THEN due
    ELSE least(m + coalesce(due_day, extract(day FROM due)::int) - 1, (m + interval '1 month')::date - 1) END
  FROM (SELECT date_trunc('month', due + make_interval(months => coalesce(months, 0)))::date AS m) x
$$;

-- A new cost ticks off one reminder of its kind: with several, the one with about that amount, then the nearest date.
-- It has to be near the due date (half the interval, at most 45 days), so last month's rent isn't taken for this
-- month's, and later than the last tick. "Other" can be anything, so there the amount or the title has to match.
-- The reminder then goes on with the costs already there, so statements can come in any order.
DROP FUNCTION IF EXISTS api.vehicle_cost_done(bigint, text, date);
DROP FUNCTION IF EXISTS api.property_cost_done(bigint, text, date);
CREATE OR REPLACE FUNCTION api.cost_done(car boolean, p_cost bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  costs text := CASE WHEN car THEN 'vehicle_costs' ELSE 'property_costs' END;
  reminders text := CASE WHEN car THEN 'vehicle_reminders' ELSE 'property_reminders' END;
  owners text := CASE WHEN car THEN 'vehicles' ELSE 'properties' END;
  owner_id text := CASE WHEN car THEN 'vehicle_id' ELSE 'property_id' END;
  rid bigint; d date;
BEGIN
  LOOP  -- first the new cost (any reminder), then that reminder (any cost)
    EXECUTE format($q$
      SELECT x.rid, x.d FROM (
        SELECT r.id AS rid, c.spent_at AS d, abs(c.spent_at - r.due_date) AS days, r.kind, coalesce(abs(api.to_eur(c.amount, c.currency)
            - api.to_eur(r.amount, o.currency)) <= 0.1 * api.to_eur(r.amount, o.currency), false) AS same_amount,
          length(r.title) >= 3 AND position(lower(r.title) IN lower(concat_ws(' ', c.note, t.counterparty, t.description))) > 0 AS same_title
        FROM %1$I c JOIN %2$I r ON r.%4$I = c.%4$I AND r.kind = c.kind JOIN %3$I o ON o.id = r.%4$I LEFT JOIN transactions t ON t.id = c.transaction_id
        WHERE CASE WHEN $2 IS NULL THEN c.id = $1 ELSE r.id = $2 END AND r.is_active
          AND abs(c.spent_at - r.due_date) <= least(coalesce(r.every_months, 3), 3) * 15 AND (r.last_done IS NULL OR c.spent_at > r.last_done)
      ) x WHERE x.kind <> 'other' OR x.same_amount OR x.same_title
      ORDER BY x.same_amount DESC, x.days, x.rid LIMIT 1 $q$, costs, reminders, owners, owner_id) INTO rid, d USING p_cost, rid;
    EXIT WHEN rid IS NULL;
    EXECUTE format('UPDATE %I SET last_done = $2, is_active = every_months IS NOT NULL, due_date = api.next_due(due_date, every_months, due_day),
      due_day = coalesce(due_day, extract(day FROM due_date)) WHERE id = $1', reminders) USING rid, d;
  END LOOP;
END $$;

-- The car or property the owner chose for this payee's payments (cost_targets), if it is still active.
CREATE OR REPLACE FUNCTION api.cost_target(mk text, car boolean) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN car THEN (SELECT v.id FROM cost_targets ct JOIN vehicles v ON v.id = ct.vehicle_id AND v.is_active WHERE ct.merchant_key = mk)
    ELSE (SELECT x.id FROM cost_targets ct JOIN properties x ON x.id = ct.property_id AND x.is_active WHERE ct.merchant_key = mk) END
$$;

-- Remembers where a bank payment's payee goes (from the cost dialog's tick box).
CREATE OR REPLACE FUNCTION api.remember_cost_target(tx bigint, vid bigint, pid bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE mk text;
BEGIN
  SELECT api.merchant_key(t.counterparty, t.description) INTO mk FROM transactions t WHERE t.id = tx;
  IF mk IS NULL OR mk = '' THEN RETURN; END IF;
  DELETE FROM cost_targets WHERE merchant_key = mk AND (vehicle_id IS NOT NULL) = (vid IS NOT NULL);
  INSERT INTO cost_targets (merchant_key, vehicle_id, property_id) VALUES (mk, vid, pid);
END $$;

-- Bank payments the categoriser marked as a car cost: [{id, car}] → costs of the payee's chosen car, else the default.
CREATE OR REPLACE FUNCTION api.link_car_costs(items jsonb) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE dflt bigint := api.default_vehicle(); vid bigint; cid bigint; r record; n int := 0;
BEGIN
  IF dflt IS NULL OR jsonb_typeof(items) <> 'array' THEN RETURN 0; END IF;
  FOR r IN
    SELECT t.id, t.booked_at, -t.amount AS amount, t.currency, x->>'car' AS kind, api.merchant_key(t.counterparty, t.description) AS mk
    FROM jsonb_array_elements(items) x JOIN transactions t ON t.id = (x->>'id')::bigint
    WHERE x->>'car' IN ('fuel', 'insurance', 'casco', 'vignette', 'tires', 'service', 'repair', 'inspection', 'tax', 'parking', 'wash', 'fine', 'other') AND t.amount < 0
      AND NOT EXISTS (SELECT 1 FROM vehicle_costs c WHERE c.transaction_id = t.id)
  LOOP
    vid := coalesce(api.cost_target(r.mk, true), dflt);
    INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, currency, transaction_id)
    VALUES (vid, r.kind, r.booked_at, r.amount, r.currency, r.id) RETURNING id INTO cid;
    PERFORM api.cost_done(true, cid);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Cars with this month's and this year's cost and the next reminder.
CREATE OR REPLACE FUNCTION api.f_vehicles__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', v.id, 'name', v.name, 'plate', v.plate, 'make_model', v.make_model, 'year', v.year,
    'monthly_budget', v.monthly_budget, 'currency', v.currency, 'is_default', v.is_default, 'is_active', v.is_active, 'note', v.note,
    'month_total', (SELECT round(coalesce(sum(api.to_eur(c.amount, c.currency)), 0), 2) FROM vehicle_costs c
      WHERE c.vehicle_id = v.id AND c.spent_at >= date_trunc('month', current_date)),
    'year_total', (SELECT round(coalesce(sum(api.to_eur(c.amount, c.currency)), 0), 2) FROM vehicle_costs c
      WHERE c.vehicle_id = v.id AND c.spent_at >= date_trunc('year', current_date)),
    'next_reminder', (SELECT jsonb_build_object('id', r.id, 'kind', r.kind, 'title', r.title, 'due_date', r.due_date)
      FROM vehicle_reminders r WHERE r.vehicle_id = v.id AND r.is_active ORDER BY r.due_date LIMIT 1)
  ) ORDER BY v.is_active DESC, v.is_default DESC, v.id), '[]'))
  FROM vehicles v
$$;

CREATE OR REPLACE FUNCTION api.f_vehicles__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r vehicles; budget numeric := CASE WHEN nullif(p->>'monthly_budget', '') IS NULL THEN NULL ELSE api.req_num(p, 'monthly_budget') END;
  yr int := nullif(p->>'year', '')::int;
BEGIN
  PERFORM api.check_amount(budget);
  IF yr IS NOT NULL AND (yr < 1900 OR yr > extract(year FROM current_date)::int + 1) THEN PERFORM api.fail('invalid_year'); END IF;
  IF coalesce((p->>'is_default')::boolean, false) THEN UPDATE vehicles SET is_default = false WHERE is_default; END IF;
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO vehicles (name, plate, make_model, year, monthly_budget, currency, is_default, is_active, note)
    VALUES (api.req_text(p, 'name', 60), upper(api.opt_text(p, 'plate', 20)), api.opt_text(p, 'make_model', 80), yr, budget,
      api.currency(p, 'currency'),
      coalesce((p->>'is_default')::boolean, false) OR NOT EXISTS (SELECT 1 FROM vehicles WHERE is_default),
      coalesce((p->>'is_active')::boolean, true), api.opt_text(p, 'note', 500))
    RETURNING * INTO r;
  ELSE
    UPDATE vehicles SET name = api.req_text(p, 'name', 60), plate = upper(api.opt_text(p, 'plate', 20)),
      make_model = api.opt_text(p, 'make_model', 80), year = yr, monthly_budget = budget, currency = api.currency(p, 'currency'),
      is_default = coalesce((p->>'is_default')::boolean, is_default), is_active = coalesce((p->>'is_active')::boolean, is_active),
      note = api.opt_text(p, 'note', 500)
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- Deletes a car with its costs and reminders (the bank transactions themselves stay).
CREATE OR REPLACE FUNCTION api.f_vehicles__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM vehicles WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  UPDATE vehicles SET is_default = true WHERE id = (SELECT id FROM vehicles WHERE is_active ORDER BY id LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM vehicles WHERE is_default);
  RETURN jsonb_build_object('ok', true);
END $$;

-- One car's year: what each month really cost (repairs and tyres show in their month), the year spread
-- over its months, by kind, every cost, the reminders. { vehicle_id, year? }
CREATE OR REPLACE FUNCTION api.f_vehicles__overview(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE v vehicles; yr int := coalesce(nullif(p->>'year', '')::int, extract(year FROM current_date)::int);
  y_start date := make_date(yr, 1, 1); y_end date := make_date(yr + 1, 1, 1);
  months_in int := CASE WHEN yr < extract(year FROM current_date) THEN 12
                        WHEN yr = extract(year FROM current_date) THEN extract(month FROM current_date)::int ELSE 0 END;
  total numeric;
BEGIN
  SELECT * INTO v FROM vehicles WHERE id = api.req_num(p, 'vehicle_id')::bigint;
  IF v.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  SELECT round(coalesce(sum(api.to_eur(amount, currency)), 0), 2) INTO total
  FROM vehicle_costs WHERE vehicle_id = v.id AND spent_at >= y_start AND spent_at < y_end;
  RETURN jsonb_build_object(
    'item', to_jsonb(v), 'year', yr, 'year_total', total, 'months_counted', months_in,
    -- the year's cost spread evenly: per month so far (this year), or over 12 (a past year)
    'avg_month', CASE WHEN months_in > 0 THEN round(total / months_in, 2) END,
    'years', (SELECT coalesce(jsonb_agg(DISTINCT extract(year FROM spent_at)::int), '[]') FROM vehicle_costs WHERE vehicle_id = v.id),
    'months', (SELECT jsonb_agg(jsonb_build_object('period', to_char(m, 'YYYY-MM'),
        'total', coalesce((SELECT round(sum(api.to_eur(c.amount, c.currency)), 2) FROM vehicle_costs c
          WHERE c.vehicle_id = v.id AND c.spent_at >= m AND c.spent_at < m + interval '1 month'), 0),
        'by_kind', coalesce((SELECT jsonb_object_agg(k.kind, k.s) FROM (SELECT c.kind, round(sum(api.to_eur(c.amount, c.currency)), 2) AS s
          FROM vehicle_costs c WHERE c.vehicle_id = v.id AND c.spent_at >= m AND c.spent_at < m + interval '1 month' GROUP BY c.kind) k), '{}')
      ) ORDER BY m)
      FROM generate_series(y_start, make_date(yr, 12, 1), interval '1 month') m),
    'by_kind', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', kind, 'total', s, 'count', n) ORDER BY s DESC)
      FROM (SELECT kind, round(sum(api.to_eur(amount, currency)), 2) AS s, count(*) AS n FROM vehicle_costs
            WHERE vehicle_id = v.id AND spent_at >= y_start AND spent_at < y_end GROUP BY kind) k), '[]'),
    'costs', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'spent_at', c.spent_at, 'amount', c.amount,
        'currency', c.currency, 'odometer', c.odometer, 'note', c.note, 'transaction_id', c.transaction_id,
        'bank_text', coalesce(nullif(t.counterparty, ''), t.description)) ORDER BY c.spent_at DESC, c.id DESC)
      FROM vehicle_costs c LEFT JOIN transactions t ON t.id = c.transaction_id
      WHERE c.vehicle_id = v.id AND c.spent_at >= y_start AND c.spent_at < y_end), '[]'),
    'reminders', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.is_active DESC, r.due_date) FROM vehicle_reminders r WHERE r.vehicle_id = v.id), '[]'),
    'last_odometer', (SELECT odometer FROM vehicle_costs WHERE vehicle_id = v.id AND odometer IS NOT NULL ORDER BY spent_at DESC, id DESC LIMIT 1)
  );
END $$;

-- A cost typed in (cash, or a correction). Bank-linked costs keep their amount and date.
CREATE OR REPLACE FUNCTION api.f_vehicles__cost_upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r vehicle_costs; vid bigint := api.req_num(p, 'vehicle_id')::bigint; k text := api.vehicle_kind(p);
  d date; amt numeric; odo numeric := api.opt_num(p, 'odometer');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vehicles WHERE id = vid) THEN PERFORM api.fail('not_found'); END IF;
  IF odo < 0 OR odo > 9999999 THEN PERFORM api.fail('invalid_odometer'); END IF;
  IF nullif(p->>'id', '') IS NOT NULL THEN
    SELECT * INTO r FROM vehicle_costs WHERE id = (p->>'id')::bigint;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  IF r.transaction_id IS NULL THEN
    d := api.check_date(api.try_date(p->>'spent_at'));
    IF d IS NULL THEN PERFORM api.fail('invalid_date'); END IF;
    amt := api.check_amount(api.req_num(p, 'amount'));
  END IF;
  IF r.id IS NULL THEN
    INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, currency, odometer, note)
    VALUES (vid, k, d, amt, api.currency(p, 'currency'), odo, api.opt_text(p, 'note', 300)) RETURNING * INTO r;
    PERFORM api.cost_done(true, r.id);
  ELSE
    UPDATE vehicle_costs SET vehicle_id = vid, kind = k, odometer = odo, note = api.opt_text(p, 'note', 300),
      spent_at = coalesce(d, spent_at), amount = coalesce(amt, amount),
      currency = CASE WHEN transaction_id IS NULL THEN api.currency(p, 'currency') ELSE currency END
    WHERE id = r.id RETURNING * INTO r;
    IF r.transaction_id IS NOT NULL AND coalesce((p->>'remember')::boolean, false) THEN
      PERFORM api.remember_cost_target(r.transaction_id, vid, NULL);
    END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_vehicles__cost_delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM vehicle_costs WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- { id?, vehicle_id, kind, title?, due_date, every_months?, remind_days_before?, amount?, is_active? }
CREATE OR REPLACE FUNCTION api.f_vehicles__reminder_upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r vehicle_reminders; vid bigint := api.req_num(p, 'vehicle_id')::bigint; k text := api.vehicle_kind(p);
  d date := api.try_date(p->>'due_date'); ev int := nullif(p->>'every_months', '')::int;
  days int := coalesce(nullif(p->>'remind_days_before', '')::int, 7);
  amt numeric := CASE WHEN nullif(p->>'amount', '') IS NULL THEN NULL ELSE api.req_num(p, 'amount') END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vehicles WHERE id = vid) THEN PERFORM api.fail('not_found'); END IF;
  IF d IS NULL THEN PERFORM api.fail('invalid_date'); END IF;
  PERFORM api.check_date(d), api.check_amount(amt);
  IF ev IS NOT NULL AND (ev < 1 OR ev > 120) THEN PERFORM api.fail('invalid_frequency'); END IF;
  IF days < 0 OR days > 60 THEN PERFORM api.fail('positive_number'); END IF;
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO vehicle_reminders (vehicle_id, kind, title, due_date, every_months, remind_days_before, amount, is_active)
    VALUES (vid, k, api.opt_text(p, 'title', 80), d, ev, days, amt, coalesce((p->>'is_active')::boolean, true)) RETURNING * INTO r;
  ELSE
    UPDATE vehicle_reminders SET vehicle_id = vid, kind = k, title = api.opt_text(p, 'title', 80), due_date = d, every_months = ev,
      due_day = CASE WHEN due_date = d THEN due_day END,
      remind_days_before = days, amount = amt, is_active = coalesce((p->>'is_active')::boolean, is_active)
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_vehicles__reminder_delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM vehicle_reminders WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Done: a repeating reminder moves on by its interval (from the due date), a one-off one is closed.
CREATE OR REPLACE FUNCTION api.f_vehicles__reminder_done(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r vehicle_reminders;
BEGIN
  UPDATE vehicle_reminders SET last_done = current_date,
    due_date = api.next_due(due_date, every_months, due_day), due_day = coalesce(due_day, extract(day FROM due_date)),
    is_active = every_months IS NOT NULL
  WHERE id = api.req_num(p, 'id')::bigint RETURNING * INTO r;
  IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- ===========================================================================
-- properties.* (the Property section)
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.property_kind(p jsonb, k text DEFAULT 'kind') RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF coalesce(p->>k, '') NOT IN ('rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'repair', 'furnishing', 'cleaning', 'other', 'rent_income') THEN PERFORM api.fail('invalid_property_cost_kind'); END IF;
  RETURN p->>k;
END $$;

-- Where bank payments for "the home" go: the default property, else the oldest active one. Rent received
-- goes to the first property that is rented out.
CREATE OR REPLACE FUNCTION api.default_property(income boolean DEFAULT false) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT id FROM properties WHERE is_active
  ORDER BY CASE WHEN income THEN (usage = 'rental') ELSE is_default END DESC, is_default DESC, id LIMIT 1
$$;

-- Bank payments the categoriser marked as a home cost or rent received: [{id, home}].
CREATE OR REPLACE FUNCTION api.link_property_costs(items jsonb) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE r record; pid bigint; cid bigint; n int := 0;
BEGIN
  IF api.default_property() IS NULL OR jsonb_typeof(items) <> 'array' THEN RETURN 0; END IF;
  FOR r IN
    SELECT t.id, t.booked_at, abs(t.amount) AS amount, t.currency, x->>'home' AS kind, api.merchant_key(t.counterparty, t.description) AS mk
    FROM jsonb_array_elements(items) x JOIN transactions t ON t.id = (x->>'id')::bigint
    WHERE x->>'home' IN ('rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'repair', 'furnishing', 'cleaning', 'other', 'rent_income')
      AND ((x->>'home' = 'rent_income' AND t.amount > 0) OR (x->>'home' <> 'rent_income' AND t.amount < 0))
      AND NOT EXISTS (SELECT 1 FROM property_costs c WHERE c.transaction_id = t.id)
  LOOP
    pid := coalesce(api.cost_target(r.mk, false), api.default_property(r.kind = 'rent_income'));
    INSERT INTO property_costs (property_id, kind, spent_at, amount, currency, transaction_id)
    VALUES (pid, r.kind, r.booked_at, r.amount, r.currency, r.id) RETURNING id INTO cid;
    PERFORM api.cost_done(false, cid);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id, 'name', x.name, 'usage', x.usage, 'address', x.address,
    'monthly_budget', x.monthly_budget, 'currency', x.currency, 'is_default', x.is_default, 'is_active', x.is_active, 'note', x.note,
    'month_total', (SELECT round(coalesce(sum(api.to_eur(c.amount, c.currency)), 0), 2) FROM property_costs c
      WHERE c.property_id = x.id AND c.kind <> 'rent_income' AND c.spent_at >= date_trunc('month', current_date)),
    'year_total', (SELECT round(coalesce(sum(api.to_eur(c.amount, c.currency)), 0), 2) FROM property_costs c
      WHERE c.property_id = x.id AND c.kind <> 'rent_income' AND c.spent_at >= date_trunc('year', current_date)),
    'next_reminder', (SELECT jsonb_build_object('id', r.id, 'kind', r.kind, 'title', r.title, 'due_date', r.due_date)
      FROM property_reminders r WHERE r.property_id = x.id AND r.is_active ORDER BY r.due_date LIMIT 1)
  ) ORDER BY x.is_active DESC, x.is_default DESC, x.id), '[]'))
  FROM properties x
$$;

CREATE OR REPLACE FUNCTION api.f_properties__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r properties; budget numeric := CASE WHEN nullif(p->>'monthly_budget', '') IS NULL THEN NULL ELSE api.req_num(p, 'monthly_budget') END;
  u text := coalesce(nullif(p->>'usage', ''), 'home');
BEGIN
  PERFORM api.check_amount(budget);
  IF u NOT IN ('home', 'rented', 'rental', 'other') THEN PERFORM api.fail('invalid_property_usage'); END IF;
  IF coalesce((p->>'is_default')::boolean, false) THEN UPDATE properties SET is_default = false WHERE is_default; END IF;
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO properties (name, usage, address, monthly_budget, currency, is_default, is_active, note)
    VALUES (api.req_text(p, 'name', 60), u, api.opt_text(p, 'address', 200), budget, api.currency(p, 'currency'),
      coalesce((p->>'is_default')::boolean, false) OR NOT EXISTS (SELECT 1 FROM properties WHERE is_default),
      coalesce((p->>'is_active')::boolean, true), api.opt_text(p, 'note', 500))
    RETURNING * INTO r;
  ELSE
    UPDATE properties SET name = api.req_text(p, 'name', 60), usage = u, address = api.opt_text(p, 'address', 200),
      monthly_budget = budget, currency = api.currency(p, 'currency'),
      is_default = coalesce((p->>'is_default')::boolean, is_default), is_active = coalesce((p->>'is_active')::boolean, is_active),
      note = api.opt_text(p, 'note', 500)
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM properties WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  UPDATE properties SET is_default = true WHERE id = (SELECT id FROM properties WHERE is_active ORDER BY id LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM properties WHERE is_default);
  RETURN jsonb_build_object('ok', true);
END $$;

-- One property's year: each month's real costs (and rent received), the year spread per month, by kind,
-- every entry, the reminders. { property_id, year? }
CREATE OR REPLACE FUNCTION api.f_properties__overview(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE x properties; yr int := coalesce(nullif(p->>'year', '')::int, extract(year FROM current_date)::int);
  y_start date := make_date(yr, 1, 1); y_end date := make_date(yr + 1, 1, 1);
  months_in int := CASE WHEN yr < extract(year FROM current_date) THEN 12
                        WHEN yr = extract(year FROM current_date) THEN extract(month FROM current_date)::int ELSE 0 END;
  total numeric; income numeric;
BEGIN
  SELECT * INTO x FROM properties WHERE id = api.req_num(p, 'property_id')::bigint;
  IF x.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  SELECT round(coalesce(sum(api.to_eur(amount, currency)) FILTER (WHERE kind <> 'rent_income'), 0), 2),
         round(coalesce(sum(api.to_eur(amount, currency)) FILTER (WHERE kind = 'rent_income'), 0), 2)
  INTO total, income
  FROM property_costs WHERE property_id = x.id AND spent_at >= y_start AND spent_at < y_end;
  RETURN jsonb_build_object(
    'item', to_jsonb(x), 'year', yr, 'year_total', total, 'year_income', income, 'months_counted', months_in,
    'avg_month', CASE WHEN months_in > 0 THEN round(total / months_in, 2) END,
    'avg_net', CASE WHEN months_in > 0 THEN round((income - total) / months_in, 2) END,
    'years', (SELECT coalesce(jsonb_agg(DISTINCT extract(year FROM spent_at)::int), '[]') FROM property_costs WHERE property_id = x.id),
    'months', (SELECT jsonb_agg(jsonb_build_object('period', to_char(m, 'YYYY-MM'),
        'total', coalesce((SELECT round(sum(api.to_eur(c.amount, c.currency)), 2) FROM property_costs c
          WHERE c.property_id = x.id AND c.kind <> 'rent_income' AND c.spent_at >= m AND c.spent_at < m + interval '1 month'), 0),
        'income', coalesce((SELECT round(sum(api.to_eur(c.amount, c.currency)), 2) FROM property_costs c
          WHERE c.property_id = x.id AND c.kind = 'rent_income' AND c.spent_at >= m AND c.spent_at < m + interval '1 month'), 0),
        'by_kind', coalesce((SELECT jsonb_object_agg(k.kind, k.s) FROM (SELECT c.kind, round(sum(api.to_eur(c.amount, c.currency)), 2) AS s
          FROM property_costs c WHERE c.property_id = x.id AND c.kind <> 'rent_income' AND c.spent_at >= m AND c.spent_at < m + interval '1 month'
          GROUP BY c.kind) k), '{}')
      ) ORDER BY m)
      FROM generate_series(y_start, make_date(yr, 12, 1), interval '1 month') m),
    'by_kind', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', kind, 'total', s, 'count', n) ORDER BY (kind = 'rent_income'), s DESC)
      FROM (SELECT kind, round(sum(api.to_eur(amount, currency)), 2) AS s, count(*) AS n FROM property_costs
            WHERE property_id = x.id AND spent_at >= y_start AND spent_at < y_end GROUP BY kind) k), '[]'),
    'costs', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'spent_at', c.spent_at, 'amount', c.amount,
        'currency', c.currency, 'note', c.note, 'transaction_id', c.transaction_id,
        'bank_text', coalesce(nullif(t.counterparty, ''), t.description)) ORDER BY c.spent_at DESC, c.id DESC)
      FROM property_costs c LEFT JOIN transactions t ON t.id = c.transaction_id
      WHERE c.property_id = x.id AND c.spent_at >= y_start AND c.spent_at < y_end), '[]'),
    'reminders', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.is_active DESC, r.due_date) FROM property_reminders r WHERE r.property_id = x.id), '[]')
  );
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__cost_upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r property_costs; pid bigint := api.req_num(p, 'property_id')::bigint; k text := api.property_kind(p); d date; amt numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM properties WHERE id = pid) THEN PERFORM api.fail('not_found'); END IF;
  IF nullif(p->>'id', '') IS NOT NULL THEN
    SELECT * INTO r FROM property_costs WHERE id = (p->>'id')::bigint;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
    -- a bank payment can't become rent received, or the other way round
    IF r.transaction_id IS NOT NULL AND (k = 'rent_income') <> (r.kind = 'rent_income') THEN PERFORM api.fail('invalid_property_cost_kind'); END IF;
  END IF;
  IF r.transaction_id IS NULL THEN
    d := api.check_date(api.try_date(p->>'spent_at'));
    IF d IS NULL THEN PERFORM api.fail('invalid_date'); END IF;
    amt := api.check_amount(api.req_num(p, 'amount'));
  END IF;
  IF r.id IS NULL THEN
    INSERT INTO property_costs (property_id, kind, spent_at, amount, currency, note)
    VALUES (pid, k, d, amt, api.currency(p, 'currency'), api.opt_text(p, 'note', 300)) RETURNING * INTO r;
    PERFORM api.cost_done(false, r.id);
  ELSE
    UPDATE property_costs SET property_id = pid, kind = k, note = api.opt_text(p, 'note', 300),
      spent_at = coalesce(d, spent_at), amount = coalesce(amt, amount),
      currency = CASE WHEN transaction_id IS NULL THEN api.currency(p, 'currency') ELSE currency END
    WHERE id = r.id RETURNING * INTO r;
    IF r.transaction_id IS NOT NULL AND coalesce((p->>'remember')::boolean, false) THEN
      PERFORM api.remember_cost_target(r.transaction_id, NULL, pid);
    END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__cost_delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM property_costs WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__reminder_upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r property_reminders; pid bigint := api.req_num(p, 'property_id')::bigint; k text := api.property_kind(p);
  d date := api.try_date(p->>'due_date'); ev int := nullif(p->>'every_months', '')::int;
  days int := coalesce(nullif(p->>'remind_days_before', '')::int, 7);
  amt numeric := CASE WHEN nullif(p->>'amount', '') IS NULL THEN NULL ELSE api.req_num(p, 'amount') END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM properties WHERE id = pid) THEN PERFORM api.fail('not_found'); END IF;
  IF d IS NULL THEN PERFORM api.fail('invalid_date'); END IF;
  PERFORM api.check_date(d), api.check_amount(amt);
  IF ev IS NOT NULL AND (ev < 1 OR ev > 120) THEN PERFORM api.fail('invalid_frequency'); END IF;
  IF days < 0 OR days > 60 THEN PERFORM api.fail('positive_number'); END IF;
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO property_reminders (property_id, kind, title, due_date, every_months, remind_days_before, amount, is_active)
    VALUES (pid, k, api.opt_text(p, 'title', 80), d, ev, days, amt, coalesce((p->>'is_active')::boolean, true)) RETURNING * INTO r;
  ELSE
    UPDATE property_reminders SET property_id = pid, kind = k, title = api.opt_text(p, 'title', 80), due_date = d, every_months = ev,
      due_day = CASE WHEN due_date = d THEN due_day END,
      remind_days_before = days, amount = amt, is_active = coalesce((p->>'is_active')::boolean, is_active)
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__reminder_delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM property_reminders WHERE id = api.req_num(p, 'id')::bigint;
  IF NOT FOUND THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_properties__reminder_done(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r property_reminders;
BEGIN
  UPDATE property_reminders SET last_done = current_date,
    due_date = api.next_due(due_date, every_months, due_day), due_day = coalesce(due_day, extract(day FROM due_date)),
    is_active = every_months IS NOT NULL
  WHERE id = api.req_num(p, 'id')::bigint RETURNING * INTO r;
  IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- ===========================================================================
-- goals.*
-- ===========================================================================

-- The goals with their progress; nw = api.net_worth_now(). A goal is measured by its own kind of money: a cash goal by
-- cash, also for how fast it grows (monthly_growth_eur, the average of the last ~90 days) and so when it is reached (eta).
CREATE OR REPLACE FUNCTION api.goals_now(nw jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  growth jsonb := '{}';  -- metric → EUR a month
BEGIN
  SELECT jsonb_build_object('net_worth', ((nw->>'total_eur')::numeric - s.total_eur) / m, 'cash', ((nw->>'cash_eur')::numeric - s.cash_eur) / m,
      'investments', ((nw->>'investments_eur')::numeric - s.investments_eur) / m)
    INTO growth
  FROM (SELECT *, (current_date - as_of) / 30.44 AS m FROM net_worth_snapshots
        WHERE as_of <= current_date - 30 ORDER BY abs(current_date - 90 - as_of) LIMIT 1) s;

  RETURN jsonb_build_object('monthly_growth_eur', round((growth->>'net_worth')::numeric, 2), 'items', coalesce((
    SELECT jsonb_agg(x ORDER BY x->>'target_date' NULLS LAST) FROM (
      SELECT jsonb_build_object(
        'id', g.id, 'name', g.name, 'target_amount', g.target_amount, 'currency', g.currency,
        'target_date', g.target_date, 'metric', g.metric, 'manual_current', g.manual_current,
        'current', cur.v, 'monthly_growth_eur', round(cur.grows, 2),
        'progress_pct', CASE WHEN g.target_amount > 0 THEN least(round(cur.v / g.target_amount * 100, 1), 100) END,
        -- no date beyond 50 years: at that pace it says nothing, and a tiny growth would leave the calendar
        'eta', CASE
          WHEN cur.v >= g.target_amount THEN current_date
          WHEN cur.grows > 0 AND (g.target_amount - cur.v) / cur.grows <= 600 THEN current_date + ((g.target_amount - cur.v) / cur.grows * 30.44)::int
        END,
        'needed_per_month', CASE WHEN g.target_date IS NOT NULL AND g.target_date > current_date AND cur.v < g.target_amount
          THEN round((g.target_amount - cur.v) / greatest((g.target_date - current_date) / 30.44, 1), 2) END
      ) AS x
      FROM goals g
      CROSS JOIN LATERAL (
        SELECT round(CASE g.metric
          WHEN 'net_worth' THEN (nw->>'total_eur')::numeric
          WHEN 'investments' THEN (nw->>'investments_eur')::numeric
          WHEN 'cash' THEN (nw->>'cash_eur')::numeric
          ELSE coalesce(g.manual_current, 0)
        END, 2) AS v, (growth->>g.metric)::numeric AS grows
      ) cur
    ) s
  ), '[]'));
END $$;

CREATE OR REPLACE FUNCTION api.f_goals__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$ SELECT api.goals_now(api.net_worth_now()) $$;

CREATE OR REPLACE FUNCTION api.f_goals__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r goals; m text := coalesce(nullif(p->>'metric', ''), 'net_worth');
BEGIN
  IF m NOT IN ('net_worth', 'investments', 'cash', 'manual') THEN PERFORM api.fail('invalid_metric'); END IF;
  IF api.check_amount(api.req_num(p, 'target_amount')) = 0 THEN PERFORM api.fail('positive_number'); END IF;
  PERFORM api.opt_date(p, 'target_date'), api.check_amount(api.opt_num(p, 'manual_current')), api.currency(p, 'currency');
  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO goals (name, target_amount, currency, target_date, metric, manual_current)
    VALUES (api.req_text(p, 'name', 100), api.req_num(p, 'target_amount'), 'EUR', nullif(p->>'target_date', '')::date, m,
      nullif(p->>'manual_current', '')::numeric)
    RETURNING * INTO r;
  ELSE
    UPDATE goals SET name = api.req_text(p, 'name', 100), target_amount = api.req_num(p, 'target_amount'),
      target_date = nullif(p->>'target_date', '')::date, metric = m, manual_current = nullif(p->>'manual_current', '')::numeric
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('goal_not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_goals__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM goals WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- markets.* (watchlist + prices)
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_markets__watchlist(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'asset_id', a.id, 'symbol', a.symbol, 'name', a.name, 'asset_class', a.asset_class, 'unit', a.unit,
    'price_source', a.price_source, 'price', pl.price, 'currency', pl.currency, 'change_24h_pct', pl.change_24h_pct,
    'updated_at', pl.updated_at,
    'history', coalesce((SELECT jsonb_agg(jsonb_build_object('date', ph.day, 'close', ph.close) ORDER BY ph.day)
      FROM price_history ph WHERE ph.asset_id = a.id AND ph.day >= current_date - 90), '[]'),
    'alerts', (SELECT count(*) FROM alert_rules ar WHERE ar.asset_id = a.id AND ar.is_active),
    'held', EXISTS (SELECT 1 FROM holdings h WHERE h.asset_id = a.id AND h.quantity <> 0)
  ) ORDER BY w.added_at), '[]'))
  FROM watchlist w
  JOIN assets a ON a.id = w.asset_id
  LEFT JOIN prices_latest pl ON pl.asset_id = a.id
$$;

CREATE OR REPLACE FUNCTION api.f_markets__watch_add(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE aid bigint := api.resolve_asset(p);
BEGIN
  INSERT INTO watchlist (asset_id) VALUES (aid) ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('ok', true, 'asset_id', aid);
END $$;

CREATE OR REPLACE FUNCTION api.f_markets__watch_remove(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM watchlist WHERE asset_id = (p->>'asset_id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- alerts.* / notifications.* / subscriptions.* / reports.*
-- ===========================================================================

CREATE OR REPLACE FUNCTION api.f_alerts__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'kind', r.kind, 'threshold', r.threshold, 'is_active', r.is_active, 'cooldown_hours', r.cooldown_hours,
    'last_triggered_at', r.last_triggered_at, 'note', r.note,
    'asset_id', r.asset_id, 'asset_symbol', a.symbol, 'asset_name', a.name, 'asset_price', pl.price, 'asset_currency', pl.currency,
    'category_id', r.category_id, 'category_name', c.name,
    'account_id', r.account_id, 'account_name', acc.name, 'account_currency', acc.currency -- low_balance: the threshold's
  ) ORDER BY r.kind, r.id), '[]'))
  FROM alert_rules r
  LEFT JOIN assets a ON a.id = r.asset_id
  LEFT JOIN prices_latest pl ON pl.asset_id = r.asset_id
  LEFT JOIN categories c ON c.id = r.category_id
  LEFT JOIN accounts acc ON acc.id = r.account_id
$$;

CREATE OR REPLACE FUNCTION api.f_alerts__upsert(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r alert_rules; k text := api.req_text(p, 'kind', 30); aid bigint;
BEGIN
  IF k NOT IN ('price_above', 'price_below', 'price_change_pct', 'budget_exceeded', 'large_expense', 'low_balance') THEN
    PERFORM api.fail('invalid_alert_kind');
  END IF;
  IF k IN ('price_above', 'price_below', 'price_change_pct') THEN
    aid := api.resolve_asset(p);
  END IF;
  IF k = 'low_balance' AND nullif(p->>'account_id', '') IS NULL THEN PERFORM api.fail('choose_account'); END IF;
  -- The threshold: a price or an amount (> 0; a low balance may be 0 or below), or a percentage.
  CASE k
    WHEN 'price_change_pct' THEN PERFORM api.check_percent(api.req_num(p, 'threshold'), 100);
    WHEN 'budget_exceeded' THEN PERFORM api.check_percent(api.req_num(p, 'threshold'), 1000);
    WHEN 'low_balance' THEN PERFORM api.check_amount(api.req_num(p, 'threshold'), true);
    ELSE IF api.check_amount(api.req_num(p, 'threshold')) = 0 THEN PERFORM api.fail('positive_number'); END IF;
  END CASE;
  -- At least an hour between two alerts of one rule (0 would e-mail the same alert every hourly run).
  IF nullif(p->>'cooldown_hours', '') IS NOT NULL
     AND ((p->>'cooldown_hours') !~ '^\d{1,3}$' OR (p->>'cooldown_hours')::int NOT BETWEEN 1 AND 720) THEN
    PERFORM api.fail('invalid_cooldown');
  END IF;
  PERFORM api.check_category(nullif(p->>'category_id', '')::bigint);
  PERFORM api.check_account(nullif(p->>'account_id', '')::bigint);

  IF nullif(p->>'id', '') IS NULL THEN
    INSERT INTO alert_rules (kind, asset_id, category_id, account_id, threshold, is_active, cooldown_hours, note)
    VALUES (k, aid, nullif(p->>'category_id', '')::bigint, nullif(p->>'account_id', '')::bigint, api.req_num(p, 'threshold'),
      coalesce((p->>'is_active')::boolean, true), coalesce((p->>'cooldown_hours')::int, 24), api.opt_text(p, 'note'))
    RETURNING * INTO r;
  ELSE
    UPDATE alert_rules SET kind = k, asset_id = aid, category_id = nullif(p->>'category_id', '')::bigint,
      account_id = nullif(p->>'account_id', '')::bigint, threshold = api.req_num(p, 'threshold'),
      is_active = coalesce((p->>'is_active')::boolean, is_active), cooldown_hours = coalesce((p->>'cooldown_hours')::int, cooldown_hours),
      note = api.opt_text(p, 'note')
    WHERE id = (p->>'id')::bigint RETURNING * INTO r;
    IF r.id IS NULL THEN PERFORM api.fail('notification_not_found'); END IF;
  END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

CREATE OR REPLACE FUNCTION api.f_alerts__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM alert_rules WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_notifications__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'unread', (SELECT count(*) FROM notifications WHERE read_at IS NULL),
    'items', coalesce(jsonb_agg(to_jsonb(n) ORDER BY n.created_at DESC), '[]'))
  FROM (
    SELECT id, created_at, kind, title, body, link, read_at, delivered FROM notifications
    WHERE NOT coalesce((p->>'unread_only')::boolean, false) OR read_at IS NULL
    ORDER BY created_at DESC
    LIMIT least(coalesce((p->>'limit')::int, 50), 200)
  ) n
$$;

CREATE OR REPLACE FUNCTION api.f_notifications__mark_read(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce((p->>'all')::boolean, false) THEN
    UPDATE notifications SET read_at = now() WHERE read_at IS NULL;
  ELSE
    UPDATE notifications SET read_at = now() WHERE id = (p->>'id')::bigint AND read_at IS NULL;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- What a monthly charge is: a 'bill' (home, energy, phone, insurance, loan, fees), a 'subscription', or neither (NULL):
-- groceries, eating out, fuel, shopping and travel, however regular. The category decides, by its seeded name or icon
-- (so a renamed one counts too), and before it the kind of car or home cost and a payee that is plainly an insurer or lender.
CREATE OR REPLACE FUNCTION api.recurring_kind(p_merchant_key text, p_category text, p_icon text, p_cost text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_category = 'Абонаменти' OR p_icon = 'repeat' THEN 'subscription'
    WHEN p_cost IN ('rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'casco')
      OR p_merchant_key ~ '(insur|versicher|assuranc|assicura|seguros?\M|ubezpiecz|asigur|застрахов|mortgage|hypothe|hipote|ipotec|ипоте|darlehen|leasing|лизинг)' THEN 'bill'
    WHEN p_category IN ('Храна и супермаркет', 'Ресторанти и кафе', 'Транспорт и гориво', 'Пазаруване', 'Пътувания')
      OR p_icon IN ('shopping-cart', 'utensils', 'car', 'shopping-bag', 'plane') THEN NULL
    WHEN p_category IN ('Жилище и наем', 'Сметки и комунални', 'Телефон и интернет', 'Такси и комисионни')
      OR p_icon IN ('home', 'receipt', 'smartphone', 'percent')
      OR p_merchant_key ~ '\m(rent|miete|loyer|alquiler|affitto|chirie|czynsz|наем|electric|elektr|électric|eléctric|elettric|energ|електр|енерг|strom|stadtwerke|топлоф|telecom|telekom|телеком)' THEN 'bill'
    ELSE 'subscription' END
$$;

-- Subscriptions and bills with where they stand, judged by the data of the account that pays them (another bank's newer
-- rows say nothing about it): its newest row, or the day a connected account was last read.
--   status: ended when that data goes on for more than 35 days past the expected date without a charge.
--   state: missed (for 5 days), upcoming (expected within 30 days, or expected and the statement not imported yet), later.
DROP VIEW IF EXISTS api.v_subscriptions;
CREATE VIEW api.v_subscriptions WITH (security_invoker = true) AS
WITH tx AS MATERIALIZED (  -- once, not per row
  SELECT account_id, max(booked_at) AS until FROM transactions WHERE NOT is_pending GROUP BY account_id
), b AS MATERIALIZED (  -- not api.v_balances: that view is dropped at every start
  SELECT account_id, max(as_of) AS as_of FROM balance_snapshots GROUP BY account_id
), s AS (
  SELECT s.id, s.merchant_key, s.display_name, s.kind, s.account_id, a.name AS account_name, s.currency, s.avg_amount, s.last_amount,
    coalesce(s.last_amount, s.avg_amount) AS amount, s.prev_amount, s.price_changed_at, s.charges, s.first_seen, s.last_seen,
    s.next_expected, s.status AS stored,
    greatest(tx.until, CASE WHEN c.provider NOT IN ('manual', 'import') THEN b.as_of END) - s.next_expected AS late
  FROM detected_subscriptions s
  LEFT JOIN accounts a ON a.id = s.account_id
  LEFT JOIN connections c ON c.id = a.connection_id
  LEFT JOIN tx ON tx.account_id = s.account_id
  LEFT JOIN b ON b.account_id = s.account_id
)
SELECT s.id, s.merchant_key, s.display_name, s.kind, s.account_id, s.account_name, s.currency, s.avg_amount, s.last_amount, s.amount,
  s.prev_amount, s.price_changed_at, s.charges, s.first_seen, s.last_seen, s.next_expected,
  CASE WHEN s.stored = 'active' AND s.late > 35 THEN 'ended' ELSE s.stored END AS status,
  CASE WHEN s.stored <> 'active' OR s.next_expected IS NULL OR s.late > 35 THEN NULL
       WHEN s.late >= 5 THEN 'missed'
       WHEN s.next_expected <= current_date + 30 THEN 'upcoming' ELSE 'later' END AS state
FROM s;

-- Bills and subscriptions, found anew each time, so an import or a changed category shows at once. amount = the latest
-- charge. status: active, ended or ignored (hidden by the owner). monthly_eur: the subscriptions that run, bills_monthly_eur:
-- the bills, monthly_total_eur: both. upcoming: the next 30 days by date.
CREATE OR REPLACE FUNCTION api.f_subscriptions__list(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE res jsonb;
BEGIN
  PERFORM api.refresh_subscriptions();
  WITH s AS (
    SELECT v.*, round(api.to_eur(v.amount, v.currency), 2) AS amount_eur FROM api.v_subscriptions v
  )
  SELECT jsonb_build_object(
    'monthly_eur', (SELECT round(coalesce(sum(amount_eur), 0), 2) FROM s WHERE status = 'active' AND kind = 'subscription'),
    'bills_monthly_eur', (SELECT round(coalesce(sum(amount_eur), 0), 2) FROM s WHERE status = 'active' AND kind = 'bill'),
    'monthly_total_eur', (SELECT round(coalesce(sum(amount_eur), 0), 2) FROM s WHERE status = 'active'),
    'upcoming_total_eur', (SELECT round(coalesce(sum(amount_eur), 0), 2) FROM s WHERE state = 'upcoming'),
    'missed_count', (SELECT count(*) FROM s WHERE state = 'missed'),
    'items', coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'display_name', s.display_name, 'kind', s.kind, 'account_id', s.account_id, 'account_name', s.account_name, 'avg_amount', s.avg_amount, 'currency', s.currency,
      'avg_amount_eur', round(api.to_eur(s.avg_amount, s.currency), 2), 'charges', s.charges,
      'amount', s.amount, 'amount_eur', s.amount_eur, 'last_amount', s.last_amount,
      'prev_amount', s.prev_amount, 'price_changed_at', s.price_changed_at, 'state', s.state,
      'first_seen', s.first_seen, 'last_seen', s.last_seen, 'next_expected', s.next_expected, 'status', s.status
    ) ORDER BY s.status, s.amount DESC), '[]'))
  INTO res FROM s;
  RETURN res;
END $$;

CREATE OR REPLACE FUNCTION api.f_subscriptions__update(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF p->>'status' NOT IN ('active', 'ignored') THEN PERFORM api.fail('invalid_status'); END IF;
  UPDATE detected_subscriptions SET status = p->>'status', updated_at = now() WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_reports__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('period', period, 'created_at', created_at, 'stats', stats) ORDER BY period DESC), '[]'))
  FROM monthly_reports
$$;

CREATE OR REPLACE FUNCTION api.f_reports__get(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE r monthly_reports;
BEGIN
  SELECT * INTO r FROM monthly_reports WHERE period = p->>'period';
  IF r.period IS NULL THEN PERFORM api.fail('report_not_found'); END IF;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- ===========================================================================
-- settings.* / facts.* / chat.* / data.*
-- ===========================================================================

-- E-mail notifications were removed with the hosted app (15.12.2026): no account e-mail, no sender.
DROP FUNCTION IF EXISTS api.account_email();
DROP FUNCTION IF EXISTS api.notify_group(text);

CREATE OR REPLACE FUNCTION api.f_settings__get(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'settings', api.setting_defaults() || coalesce((SELECT jsonb_object_agg(key, value) FROM user_settings), '{}')
  )
$$;

-- Each setting is checked for its type (security audit, 04.11.2026), so a wrong value is a 400, never a
-- failed cast later in a job.
CREATE OR REPLACE FUNCTION api.f_settings__set(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE k text := api.req_text(p, 'key', 60); v jsonb := p->'value';
BEGIN
  IF k NOT IN ('monthly_report_enabled', 'insights_enabled', 'language', 'onboarding', 'nav_show_all', 'mcp_writes', 'own_names') THEN
    PERFORM api.fail('unknown_setting');
  END IF;
  -- The welcome guide's place (onboarding, 08.11.2026): { step 0-3, tracks [...], done, checklist_hidden, reopened },
  -- nothing else. reopened (11.11.2026): opened again by hand, so the guide shows on an account that has data.
  IF k = 'onboarding' AND (jsonb_typeof(v) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_each(v) e WHERE e.key NOT IN ('step', 'tracks', 'done', 'checklist_hidden', 'reopened'))
     OR (v ? 'step' AND (jsonb_typeof(v->'step') <> 'number' OR (v->>'step') NOT IN ('0', '1', '2', '3')))
     OR (v ? 'done' AND jsonb_typeof(v->'done') <> 'boolean')
     OR (v ? 'checklist_hidden' AND jsonb_typeof(v->'checklist_hidden') <> 'boolean')
     OR (v ? 'reopened' AND jsonb_typeof(v->'reopened') <> 'boolean')
     OR (v ? 'tracks' AND (jsonb_typeof(v->'tracks') <> 'array' OR jsonb_array_length(v->'tracks') > 7
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v->'tracks') t
                  WHERE t #>> '{}' IS NULL OR (t #>> '{}') NOT IN ('bank', 'investments', 'crypto', 'gold_cash', 'car', 'property', 'budget'))))) THEN
    PERFORM api.fail('invalid_setting:' || k);
  END IF;
  IF k = 'language' AND (jsonb_typeof(v) IS DISTINCT FROM 'string' OR (v #>> '{}') NOT IN ('en', 'bg', 'de', 'es', 'fr', 'it', 'pl', 'ro')) THEN
    PERFORM api.fail('invalid_language');
  END IF;
  -- own_names (25.12.2026): how the user's name stands on their accounts, for transfers between them; first and last name.
  IF k = 'own_names' AND (CASE WHEN jsonb_typeof(v) = 'array' THEN jsonb_array_length(v) > 5 OR EXISTS (SELECT 1 FROM jsonb_array_elements(v) n
      WHERE jsonb_typeof(n) <> 'string' OR length(n #>> '{}') > 80 OR api.norm_text(n #>> '{}') !~ '[[:alpha:]]{2,} [[:alpha:]]{2,}') ELSE true END) THEN
    PERFORM api.fail('own_names');
  END IF;
  -- mcp_writes (15.12.2026): AI apps connected over MCP may also add and change data (server/mcp/tools.ts).
  IF k IN ('monthly_report_enabled', 'insights_enabled', 'nav_show_all', 'mcp_writes') AND jsonb_typeof(v) IS DISTINCT FROM 'boolean' THEN
    PERFORM api.fail('invalid_setting:' || k);
  END IF;
  INSERT INTO user_settings (key, value, updated_at) VALUES (k, coalesce(v, 'null'::jsonb), now())
  ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_facts__list(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.created_at), '[]')) FROM user_facts f
$$;

-- A fact goes into the assistant's instructions on every message, so it is one clean line (no line breaks,
-- no leading list or heading marks that could pose as a new rule), at most 300 characters, and at most 50
-- facts per user (security audit lead 11, 05.11.2026).
CREATE OR REPLACE FUNCTION api.f_facts__add(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r user_facts; f text := api.one_line(regexp_replace(api.req_text(p, 'fact', 500), '^[\s\-*#>|•]+', ''), 300);
BEGIN
  IF length(f) < 3 THEN PERFORM api.fail('missing_field:fact'); END IF;
  IF (SELECT count(*) FROM user_facts) >= 50 THEN PERFORM api.fail('too_many_facts'); END IF;
  INSERT INTO user_facts (fact) VALUES (f) RETURNING * INTO r;
  RETURN jsonb_build_object('item', to_jsonb(r));
END $$;

-- ---------------------------------------------------------------------------
-- assistant.*: what the assistant wants to change waits for the user (security audit lead 11).
-- ---------------------------------------------------------------------------

-- { method, params } from the assistant's write tools → a pending action the user confirms or dismisses in
-- the app. At most 20 pending per user; pending ones older than a day are dropped.
CREATE OR REPLACE FUNCTION api.f_assistant__propose(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE m text := api.req_text(p, 'method', 40); prm jsonb := p->'params'; r assistant_actions;
BEGIN
  IF m NOT IN ('transactions.add', 'recurring.mark_done', 'alerts.upsert', 'facts.add') THEN PERFORM api.fail('invalid_action'); END IF;
  IF jsonb_typeof(prm) IS DISTINCT FROM 'object' OR length(prm::text) > 4000 THEN PERFORM api.fail('invalid_input'); END IF;
  PERFORM api.currency(prm, 'currency'); -- refused now, while the assistant can still put it right
  DELETE FROM assistant_actions WHERE status = 'pending' AND created_at < now() - interval '1 day';
  IF (SELECT count(*) FROM assistant_actions WHERE status = 'pending') >= 20 THEN PERFORM api.fail('too_many_pending'); END IF;
  INSERT INTO assistant_actions (method, params) VALUES (m, jsonb_strip_nulls(prm)) RETURNING * INTO r;
  RETURN jsonb_build_object('pending', true, 'action_id', r.id,
    'note', 'Not saved yet: the owner must press Confirm under the chat in the app.');
END $$;

-- The pending actions, newest first, with what the app needs to describe them (the recurring investment's
-- name, the asset's symbol, the category's name).
CREATE OR REPLACE FUNCTION api.f_assistant__actions(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'method', a.method, 'params', a.params, 'created_at', a.created_at,
    'recurring_name', (SELECT ri.name FROM recurring_investments ri WHERE ri.id = (a.params->>'id')::bigint AND a.method = 'recurring.mark_done'),
    'asset_symbol', (SELECT s.symbol FROM assets s WHERE s.id = (a.params->>'asset_id')::bigint AND a.method = 'alerts.upsert'),
    'category_name', (SELECT c.name FROM categories c WHERE c.id = (a.params->>'category_id')::bigint AND a.method = 'transactions.add'),
    -- the currency its amount is saved in; null: euro
    'currency', CASE a.method
      WHEN 'recurring.mark_done' THEN (SELECT ri.currency FROM recurring_investments ri WHERE ri.id = (a.params->>'id')::bigint)
      WHEN 'alerts.upsert' THEN (SELECT pl.currency FROM prices_latest pl WHERE pl.asset_id = (a.params->>'asset_id')::bigint)
      WHEN 'transactions.add' THEN coalesce(upper(nullif(a.params->>'currency', '')), (
        SELECT acc.currency FROM accounts acc JOIN connections c ON c.id = acc.connection_id
        WHERE CASE WHEN nullif(a.params->>'account_id', '') IS NULL THEN c.provider = 'manual' AND acc.external_id = 'cash'
          ELSE acc.id = (a.params->>'account_id')::bigint END))
    END
  ) ORDER BY a.id DESC), '[]'))
  FROM assistant_actions a
  WHERE a.status = 'pending' AND a.created_at > now() - interval '1 day'
$$;

-- { id } → runs the stored method for the user (the same checks as when they do it themselves) and marks the
-- action done. Only a pending action of the user's own, at most a day old.
CREATE OR REPLACE FUNCTION api.f_assistant__confirm(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r assistant_actions; res jsonb;
BEGIN
  SELECT * INTO r FROM assistant_actions WHERE id = (p->>'id')::bigint AND status = 'pending' AND created_at > now() - interval '1 day' FOR UPDATE;
  IF r.id IS NULL THEN PERFORM api.fail('not_found'); END IF;
  EXECUTE format('SELECT api.%I($1)', 'f_' || replace(r.method, '.', '__')) INTO res USING r.params;
  UPDATE assistant_actions SET status = 'done', result = res, decided_at = now() WHERE id = r.id;
  RETURN jsonb_build_object('ok', true, 'result', res);
END $$;

CREATE OR REPLACE FUNCTION api.f_assistant__dismiss(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE assistant_actions SET status = 'dismissed', decided_at = now() WHERE id = (p->>'id')::bigint AND status = 'pending';
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_facts__delete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM user_facts WHERE id = (p->>'id')::bigint;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION api.f_chat__history(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.created_at, m.id), '[]'))
  FROM (SELECT * FROM chat_messages ORDER BY created_at DESC, id DESC LIMIT least(coalesce((p->>'limit')::int, 50), 200)) m
$$;

CREATE OR REPLACE FUNCTION api.f_chat__clear(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM chat_messages;
  DELETE FROM assistant_actions; -- what it proposed, with the details from the chat
  RETURN jsonb_build_object('ok', true);
END $$;

-- Everything KontoMate stores about the user (GDPR export): the settings by key, every other table of api.user_tables() and
-- the assets they refer to. Keys aren't in the database. In parts, because an answer over about 16 MB (30,000 payments)
-- breaks PGlite, and then it answers nothing any more until a restart; server/export.ts joins them.
-- {} → { exported_at, settings, assets, tables: [name] }; { table, skip } → that table's next rows in the order of its key,
-- up to 2000 of them or 4 MB; [] after the last one.
CREATE OR REPLACE FUNCTION api.f_data__export(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE tables text[] := array_remove(api.user_tables(), 'user_settings'); t text := p->>'table'; k text; rows jsonb;
BEGIN
  IF t IS NULL THEN
    RETURN jsonb_build_object('exported_at', now(), 'tables', tables, 'settings', (SELECT coalesce(jsonb_object_agg(key, value), '{}') FROM user_settings),
      'assets', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]') FROM assets x
        WHERE x.owner_user_id IS NOT NULL OR x.id IN (SELECT asset_id FROM holdings UNION SELECT asset_id FROM watchlist)));
  END IF;
  IF t <> ALL(tables) THEN PERFORM api.fail('invalid_input'); END IF;
  SELECT string_agg(format('x.%I', a.attname), ', ' ORDER BY c.n) INTO k FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY c(att, n)
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = c.att WHERE i.indrelid = t::regclass AND i.indisprimary;
  EXECUTE format('SELECT coalesce(jsonb_agg(z.r ORDER BY z.n), ''[]'') FROM (
      SELECT y.r, y.n, sum(octet_length(y.r::text)) OVER (ORDER BY y.n) AS size
      FROM (SELECT to_jsonb(x) AS r, row_number() OVER (ORDER BY %1$s) AS n FROM (SELECT * FROM %2$I x ORDER BY %1$s OFFSET $1 LIMIT 2000) x) y) z
    WHERE z.n = 1 OR z.size <= 4000000', k, t)
  INTO rows USING coalesce(api.opt_num(p, 'skip'), 0)::int;
  RETURN rows;
END $$;

-- Delete all personal finance data and the stored platform keys: what is left is a new account that keeps its settings and
-- categories (and the shared market assets with their prices).
-- Only reachable through /api/data-delete, which first closes the bank consents.
CREATE OR REPLACE FUNCTION api.i_data__delete_all(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF p->>'confirm' IS DISTINCT FROM 'ИЗТРИЙ' THEN PERFORM api.fail('confirm_delete'); END IF;
  DELETE FROM transactions; DELETE FROM balance_snapshots; DELETE FROM holdings; DELETE FROM investment_income;
  DELETE FROM accounts a USING connections c WHERE c.id = a.connection_id AND c.provider <> 'manual';
  DELETE FROM connections WHERE provider <> 'manual';
  -- Cash and manual assets stay, without a known balance: the next entry would bring the old one back.
  UPDATE accounts SET anchor_amount = NULL, anchor_date = NULL, anchor_seq = NULL, low_balance_threshold = NULL;
  DELETE FROM net_worth_snapshots; DELETE FROM income_sources; DELETE FROM planned_expenses;
  DELETE FROM purchases; DELETE FROM imported_files; DELETE FROM vehicles; DELETE FROM properties; DELETE FROM recurring_investments; DELETE FROM goals; DELETE FROM watchlist; DELETE FROM alert_rules;
  DELETE FROM notifications; DELETE FROM detected_subscriptions; DELETE FROM transfer_rejections;
  DELETE FROM monthly_reports; DELETE FROM category_rules; DELETE FROM user_facts;
  UPDATE categories SET monthly_budget = NULL;
  DELETE FROM assets WHERE owner_user_id = api.uid();
  -- The owner's name, and the note about the demo: else "remove the demo" would later reset the owner's own limits.
  DELETE FROM user_settings WHERE key IN ('own_names', 'demo_data');
  PERFORM api.f_chat__clear('{}'), api.default_alerts();
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- internal: sync.* / connections.* / data.*  (the local server only, never the browser)
-- ===========================================================================

-- One payment of a bank's list, cleaned (api.store_bank_rows).
DROP TYPE IF EXISTS api.bank_in;
CREATE TYPE api.bank_in AS (ord int, ext text, ids text[], day date, amount numeric, currency text, descr text, cp text, pending boolean, known boolean);

-- A stored row as the bank gave it: its own values lie under the fields the user edited.
CREATE OR REPLACE FUNCTION api.bank_side(t transactions) RETURNS TABLE (day date, amount numeric, descr text, cp text, synced boolean)
LANGUAGE sql STABLE ROWS 1 AS $$ -- a set of one row, which the planner inlines
  SELECT coalesce((t.bank_values->>'booked_at')::date, t.booked_at), coalesce((t.bank_values->>'amount')::numeric, t.amount),
    CASE WHEN t.bank_values ? 'description' THEN t.bank_values->>'description' ELSE t.description END,
    CASE WHEN t.bank_values ? 'counterparty' THEN t.bank_values->>'counterparty' ELSE t.counterparty END,
    t.import_id IS NULL AND t.external_id NOT LIKE 'merged-%' -- not a statement's row merged into this account
$$;

-- The days and amounts under which a row can be the same payment as another one: as the bank or the statement gave it,
-- as the user corrected it, and both ways while nobody has said the direction. guess: 0 for the surer one, which goes
-- first (of "in or out?" that is what the user said).
CREATE OR REPLACE FUNCTION api.faces(t transactions) RETURNS TABLE (day date, amount numeric, guess int)
LANGUAGE sql STABLE ROWS 2 AS $$
  SELECT v.day, v.amount, v.guess FROM api.bank_side(t) b CROSS JOIN LATERAL (VALUES
    (b.day, b.amount, (b.day = t.booked_at AND b.amount = -t.amount)::int, true),
    (b.day, -b.amount, 0, t.direction_unknown),
    (t.booked_at, t.amount, (b.day <> t.booked_at OR b.amount <> -t.amount)::int, (b.day, b.amount) <> (t.booked_at, t.amount))
  ) v(day, amount, guess, ok) WHERE v.ok
$$;

-- What a row says, for "the same payment": its text, or without one its other party.
CREATE OR REPLACE FUNCTION api.row_text(descr text, cp text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(btrim(regexp_replace(coalesce(nullif(btrim(descr), ''), cp, ''), '\s+', ' ', 'g')))
$$;

-- Whether two texts name the same payee: one lies inside the other, or they share a word of 4+ letters that isn't
-- one of those most bank lines have (payment words, Bulgarian cities).
CREATE OR REPLACE FUNCTION api.similar_text(a text, b text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN least(length(x), length(y)) < 3 THEN x = y AND x <> ''
    WHEN position(x IN y) > 0 OR position(y IN x) > 0 THEN true
    ELSE EXISTS (SELECT 1 FROM unnest(string_to_array(x, ' ')) w WHERE length(w) >= 4 AND w = ANY(string_to_array(y, ' '))
      AND w !~ '^(payment|purchase|card|debit|credit|visa|mastercard|contactless|transaction|transfer|withdrawal|deposit|плащане|покупка|карта|картова|картово|превод|транзакция|операция|дебитна|кредитна|теглене|сметка|kartenzahlung|lastschrift|überweisung|gutschrift|kauf|pago|compra|tarjeta|transferencia|paiement|achat|carte|virement|pagamento|acquisto|carta|bonifico|płatność|zakup|kartą|przelew|plata|plată|cumparare|cumpărare|bulgaria|българия|sofia|софия|plovdiv|пловдив|varna|варна|burgas|бургас)$') END
  FROM (SELECT api.norm_text(a) AS x, api.norm_text(b) AS y) n
$$;

-- Moves what the user did with one row to another that stays: category, note, edited fields, transfer, turned-down
-- transfers, car or home cost. What the staying row already has of its own wins.
CREATE OR REPLACE FUNCTION api.hand_over(p_from bigint, p_to bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE a transactions; b transactions; peer transactions;
BEGIN
  SELECT * INTO a FROM transactions WHERE id = p_from;
  SELECT * INTO b FROM transactions WHERE id = p_to;
  IF a.id IS NULL OR b.id IS NULL OR a.id = b.id THEN RETURN; END IF;
  SELECT * INTO peer FROM transactions WHERE id = a.transfer_peer_id AND id <> b.id AND amount * b.amount < 0;
  IF peer.id IS NOT NULL AND b.transfer_peer_id IS NULL AND b.category_source IS DISTINCT FROM 'user' THEN
    UPDATE transactions SET transfer_peer_id = NULL WHERE id = a.id;
    UPDATE transactions SET transfer_peer_id = b.id WHERE id = peer.id;
    UPDATE transactions SET transfer_peer_id = peer.id, category_id = a.category_id, category_source = a.category_source WHERE id = b.id;
  ELSIF a.transfer_peer_id IS NULL AND b.transfer_peer_id IS NULL
    AND ((a.category_source = 'user' AND b.category_source IS DISTINCT FROM 'user') OR (a.category_source IS NOT NULL AND b.category_source IS NULL)) THEN
    UPDATE transactions SET category_id = a.category_id, category_source = a.category_source WHERE id = b.id;
  END IF;
  IF a.note IS NOT NULL AND a.note IS DISTINCT FROM b.note THEN
    UPDATE transactions SET note = left(concat_ws(' · ', note, a.note), 500) WHERE id = b.id;
  END IF;
  IF a.edited <> '{}' AND b.edited = '{}' THEN
    UPDATE transactions t SET edited = a.edited,
      bank_values = (SELECT jsonb_object_agg(f, to_jsonb(t) -> f) FROM unnest(a.edited) f)
        || CASE WHEN t.direction_unknown AND 'amount' = ANY(a.edited) THEN '{"direction_unknown": true}' ELSE '{}' END::jsonb,
      booked_at = CASE WHEN 'booked_at' = ANY(a.edited) THEN a.booked_at ELSE t.booked_at END,
      amount = CASE WHEN 'amount' = ANY(a.edited) THEN a.amount ELSE t.amount END,
      description = CASE WHEN 'description' = ANY(a.edited) THEN a.description ELSE t.description END,
      counterparty = CASE WHEN 'counterparty' = ANY(a.edited) THEN a.counterparty ELSE t.counterparty END,
      direction_unknown = t.direction_unknown AND NOT 'amount' = ANY(a.edited)
    WHERE t.id = b.id;
  END IF;
  -- The file of a repeated statement row has the staying one too (imports.undo).
  UPDATE transactions SET also_in = array_remove(also_in || a.also_in || a.import_id, NULL) WHERE id = b.id AND (a.import_id IS NOT NULL OR a.also_in <> '{}');
  UPDATE vehicle_costs SET transaction_id = b.id WHERE transaction_id = a.id AND NOT EXISTS (SELECT 1 FROM vehicle_costs WHERE transaction_id = b.id);
  UPDATE property_costs SET transaction_id = b.id WHERE transaction_id = a.id AND NOT EXISTS (SELECT 1 FROM property_costs WHERE transaction_id = b.id);
  PERFORM api.costs_follow(ARRAY[b.id]);
  INSERT INTO transfer_rejections (out_id, in_id)
  SELECT CASE WHEN out_id = a.id THEN b.id ELSE out_id END, CASE WHEN in_id = a.id THEN b.id ELSE in_id END
  FROM transfer_rejections WHERE a.id IN (out_id, in_id) AND b.id NOT IN (out_id, in_id) ON CONFLICT DO NOTHING;
END $$;

-- Car and home costs made from transactions follow their day and amount.
CREATE OR REPLACE FUNCTION api.costs_follow(ids bigint[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE vehicle_costs c SET spent_at = t.booked_at, amount = abs(t.amount), currency = t.currency FROM transactions t
  WHERE t.id = ANY(ids) AND c.transaction_id = t.id AND (c.spent_at, c.amount, c.currency) IS DISTINCT FROM (t.booked_at, round(abs(t.amount), 2), t.currency);
  UPDATE property_costs c SET spent_at = t.booked_at, amount = abs(t.amount), currency = t.currency FROM transactions t
  WHERE t.id = ANY(ids) AND c.transaction_id = t.id AND (c.spent_at, c.amount, c.currency) IS DISTINCT FROM (t.booked_at, round(abs(t.amount), 2), t.currency);
END $$;

-- Rows whose money turned from out to in or back: what a rule or the AI chose, a linked transfer and car or home costs
-- were for the other direction. The rules see them, and the other side of the transfer, again.
CREATE OR REPLACE FUNCTION api.sign_changed(ids bigint[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE peers bigint[] := ARRAY(SELECT id FROM transactions WHERE transfer_peer_id = ANY(ids));
BEGIN
  UPDATE transactions SET transfer_peer_id = NULL, category_id = NULL, category_source = NULL
  WHERE id = ANY(peers) OR (id = ANY(ids) AND (transfer_peer_id IS NOT NULL OR category_source <> 'user'));
  DELETE FROM vehicle_costs WHERE transaction_id = ANY(ids);
  DELETE FROM property_costs WHERE transaction_id = ANY(ids);
  PERFORM api.apply_category_rules(ids || peers);
END $$;

-- Stores the payments of one bank account: { transactions, complete_from?, sync_version? } (shape: i_sync__store).
-- complete_from: the list holds every payment the bank has from this day on. → how many of them are stored.
-- Banks give one payment changing ids, days and texts, so every listed payment first looks for the row it already
-- is, one to one and the surest sign first. That row takes the bank's id and values and keeps what the user did with
-- it (category, note, links, edited fields). A payment is lost only if a row is taken for another one, so anything
-- less than the same day, text and amount counts only where a complete list no longer has the stored row.
CREATE OR REPLACE FUNCTION api.store_bank_rows(p_acc bigint, acc jsonb, hide text[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  full_from date := api.try_date(acc->>'complete_from');
  old_rows boolean := (SELECT sync_version = 0 FROM accounts WHERE id = p_acc); -- may hold rows of 0.1.2
  inc api.bank_in[]; lo date; hi date;
  got bigint[];             -- per listed payment: its row; 0 when the user deleted it
  used bigint[] := '{}';    -- the rows found so far
  extra bigint[] := '{}';   -- rows to remove
  flipped bigint[]; tomb bigint[] := '{}';
  k int; m record; n int;
BEGIN
  -- The bank's own name as "payee" on its card lines (Postbank: Eurobank Bulgaria AD) says nothing and made one
  -- "remember" rule catch every card payment: cleared, also on rows stored before.
  UPDATE transactions SET counterparty = NULL WHERE account_id = p_acc AND lower(counterparty) = ANY(hide) AND NOT 'counterparty' = ANY(edited);
  -- The list with every payment once: a pending twin gives way to the booked one.
  SELECT array_agg(ROW(u.ord, u.ext, u.ids, u.day, u.amount, u.currency, u.descr, u.cp, u.pending, u.known)::api.bank_in ORDER BY u.ord), min(u.day), max(u.day)
  INTO inc, lo, hi
  FROM (
    SELECT d.*, row_number() OVER (ORDER BY d.o)::int AS ord FROM (
      SELECT DISTINCT ON (x.ext, x.day, abs(x.amount), x.currency, x.descr) x.*, bool_or(NOT x.pending) OVER (PARTITION BY x.ext) AS booked FROM (
        SELECT e.o, left(e.v->>'external_id', 200) AS ext,
          ARRAY(SELECT left(i, 200) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.v->'old_ids') = 'array' THEN e.v->'old_ids' ELSE '[]' END) i) AS ids,
          (e.v->>'booked_at')::date AS day, round((e.v->>'amount')::numeric, 4) AS amount, upper(coalesce(e.v->>'currency', acc->>'currency')) AS currency,
          left(e.v->>'description', 500) AS descr, CASE WHEN lower(e.v->>'counterparty') = ANY(hide) THEN NULL ELSE left(nullif(e.v->>'counterparty', ''), 200) END AS cp,
          coalesce((e.v->>'is_pending')::boolean, false) AS pending, coalesce((e.v->>'direction_known')::boolean, true) AS known
        FROM jsonb_array_elements(acc->'transactions') WITH ORDINALITY AS e(v, o) WHERE nullif(e.v->>'external_id', '') IS NOT NULL
      ) x ORDER BY x.ext, x.day, abs(x.amount), x.currency, x.descr, x.pending, x.o
    ) d WHERE NOT (d.pending AND d.booked)
  ) u;
  n := coalesce(cardinality(inc), 0);
  got := array_fill(NULL::bigint, ARRAY[n]);

  -- 1 the same id, 2 an older id, 3 the same text: each with the same day and amount. 4: the same but for the sign,
  -- which 0.1.2 could store wrong and which isn't known where the bank didn't say it, now or before.
  FOR k IN 1..4 LOOP
    FOR m IN
      WITH i AS (
        SELECT x.ord, x.day, x.currency, x.known, x.amount, q.v, q.a, row_number() OVER (PARTITION BY q.v, x.day, x.currency, q.a ORDER BY x.known DESC, x.ord) AS n
        FROM unnest(inc) x CROSS JOIN LATERAL (
          SELECT v, CASE WHEN k = 3 THEN x.amount ELSE abs(x.amount) END AS a
          FROM unnest(CASE k WHEN 1 THEN ARRAY[x.ext] WHEN 2 THEN x.ids WHEN 3 THEN ARRAY[api.row_text(x.descr, x.cp)] ELSE ARRAY[api.row_text(x.descr, NULL)] END) v) q
        WHERE got[x.ord] IS NULL
      ), s AS (
        SELECT t.id, b.day, t.currency, b.synced, t.direction_unknown, t.amount, q.v, q.a, row_number() OVER (PARTITION BY q.v, b.day, t.currency, q.a
          ORDER BY k = 3 AND t.amount <> q.a, t.direction_unknown, (t.category_source = 'user' OR t.note IS NOT NULL OR t.edited <> '{}') DESC NULLS LAST, t.id) AS n
        FROM transactions t CROSS JOIN LATERAL api.bank_side(t) b CROSS JOIN LATERAL (
          SELECT CASE k WHEN 1 THEN t.external_id WHEN 2 THEN t.external_id WHEN 3 THEN api.row_text(b.descr, b.cp) ELSE api.row_text(b.descr, NULL) END AS v,
            CASE WHEN k = 3 THEN b.amount ELSE abs(b.amount) END AS a) q
        WHERE t.account_id = p_acc AND t.id <> ALL(used) AND (t.booked_at BETWEEN lo AND hi OR t.bank_values IS NOT NULL)
      )
      SELECT DISTINCT ON (i.ord) i.ord, s.id FROM i JOIN s USING (v, day, currency, a, n)
      WHERE k < 4 OR (old_rows AND full_from IS NOT NULL AND s.synced) OR s.direction_unknown OR NOT i.known OR s.amount = i.amount
      ORDER BY i.ord, s.id
    LOOP
      got[m.ord] := m.id; used := used || m.id;
    END LOOP;
  END LOOP;

  -- A payment that has its row, stored once more under an id 0.1.2 gave it: a copy, not one of the payments below.
  IF old_rows THEN
    FOR m IN
      SELECT DISTINCT ON (t.id) t.id, got[i.ord] AS stays FROM unnest(inc) i JOIN transactions t ON t.account_id = p_acc AND t.external_id = ANY(i.ids) AND t.currency = i.currency
      CROSS JOIN LATERAL api.bank_side(t) b WHERE got[i.ord] IS NOT NULL AND t.id <> ALL(used) AND b.day = i.day AND abs(b.amount) = abs(i.amount) ORDER BY t.id, i.ord
    LOOP
      PERFORM api.hand_over(m.id, m.stays);
      extra := extra || m.id;
    END LOOP;
  END IF;

  -- The rest by likeness, the likeliest pair first: 5 a pending payment under its id (day and amount may change),
  -- 6 the bank reworded or moved a payment: its complete list no longer has the old version (its first day may be
  -- listed in part, and some banks give fewer days than asked for, but never less than two weeks), 7 a pending payment that booked, 8 and 9 the row of a statement merged into this account.
  FOR m IN
    SELECT i.ord, s.id FROM (SELECT * FROM unnest(inc) x WHERE got[x.ord] IS NULL) i
    JOIN (SELECT t.id, t.external_id, t.currency, t.is_pending, v.*, b.descr, b.cp, b.synced, f.period_to FROM transactions t
          CROSS JOIN LATERAL api.bank_side(t) b CROSS JOIN LATERAL api.faces(t) v LEFT JOIN imported_files f ON f.id = t.import_id
          WHERE t.account_id = p_acc AND t.id <> ALL(used || extra) AND (t.booked_at BETWEEN lo - 30 AND hi + 5 OR t.bank_values IS NOT NULL)) s
      ON s.currency = i.currency AND (s.amount = i.amount OR (s.amount = -i.amount AND (NOT i.known OR (old_rows AND s.synced))) OR (s.is_pending AND s.external_id = ANY(i.ids || i.ext)))
    CROSS JOIN LATERAL (SELECT api.similar_text(concat_ws(' ', i.descr, i.cp), concat_ws(' ', s.descr, s.cp)) AS alike,
      api.row_text(i.descr, i.cp) AS i_txt, api.row_text(s.descr, s.cp) AS s_txt) w
    CROSS JOIN LATERAL (SELECT CASE
      WHEN s.is_pending AND s.external_id = ANY(i.ids || i.ext) THEN 5
      WHEN s.synced AND s.day > full_from AND s.day >= least(lo, current_date - 14) AND NOT s.is_pending AND NOT i.pending
        AND ((s.day = i.day AND (w.alike OR w.i_txt = '' OR w.s_txt = '')) OR (w.i_txt = w.s_txt AND w.i_txt <> '' AND (s.amount = i.amount OR NOT i.known) AND abs(s.day - i.day) <= 5)) THEN 6
      WHEN s.is_pending AND w.alike AND i.day - s.day BETWEEN -1 AND 7 THEN 7
      WHEN NOT s.synced AND NOT i.pending AND s.day = i.day THEN 8
      WHEN NOT s.synced AND NOT i.pending AND w.alike AND abs(s.day - i.day) <= 3 AND i.day <= coalesce(s.period_to, s.day) THEN 9 END AS rank) r
    WHERE r.rank IS NOT NULL ORDER BY r.rank, s.guess, (i.known AND s.amount = i.amount) DESC, w.i_txt = w.s_txt DESC, api.similar_text(i.descr, s.descr) IS TRUE DESC, abs(s.day - i.day), s.id, i.ord
  LOOP
    CONTINUE WHEN got[m.ord] IS NOT NULL OR m.id = ANY(used);
    got[m.ord] := m.id; used := used || m.id;
  END LOOP;

  -- What the user deleted stays deleted: one listed payment for each, after every row found its own. A row that came
  -- after that under an id of 0.1.2 is the same payment, stored again when the user went back to it for a while.
  FOR m IN
    SELECT i.ord, i.ext, i.day, d.id, t.id AS again FROM unnest(inc) i LEFT JOIN transactions t ON t.id = got[i.ord] JOIN deleted_transactions d ON d.account_id = p_acc AND d.currency = i.currency AND abs(d.amount) = abs(i.amount)
      AND ((d.external_id = ANY(i.ids || i.ext) AND abs(d.booked_at - i.day) <= 5) OR (d.booked_at = i.day AND d.txt = md5(api.row_text(i.descr, i.cp))))
    WHERE got[i.ord] IS NULL OR (old_rows AND t.external_id = ANY(i.ids) AND t.created_at > d.created_at AND t.note IS NULL AND t.category_source IS DISTINCT FROM 'user')
    ORDER BY t.id IS NOT NULL, d.external_id = i.ext DESC, abs(d.booked_at - i.day), d.id, i.ord
  LOOP
    CONTINUE WHEN got[m.ord] IS DISTINCT FROM m.again OR m.id = ANY(tomb);
    IF m.again IS NOT NULL THEN extra := extra || m.again; END IF;
    got[m.ord] := 0; tomb := tomb || m.id;
    UPDATE deleted_transactions SET external_id = m.ext, booked_at = m.day WHERE id = m.id;
  END LOOP;

  -- 0.1.2 stored a payment again whenever the bank changed its id. On the first complete list a row left over is such
  -- a repeat when it says the same as a listed payment that has its row, or as that row did; any other row stays.
  IF old_rows AND full_from IS NOT NULL THEN
    FOR m IN
      SELECT t.id, (SELECT got[i.ord] FROM unnest(inc) i JOIN transactions o ON o.id = got[i.ord] CROSS JOIN LATERAL api.bank_side(o) w
          CROSS JOIN LATERAL (VALUES (i.descr, i.cp), (w.descr, w.cp)) x(descr, cp)
          WHERE i.day = b.day AND i.currency = t.currency AND abs(i.amount) = abs(b.amount) AND api.norm_text(x.descr) = api.norm_text(b.descr)
            AND (api.norm_text(x.descr) <> '' OR i.amount <> b.amount OR api.norm_text(x.cp) = api.norm_text(b.cp))
          ORDER BY i.amount = b.amount DESC, i.ord LIMIT 1) AS stays
      FROM transactions t CROSS JOIN LATERAL api.bank_side(t) b
      WHERE t.account_id = p_acc AND b.synced AND b.day > full_from AND t.id <> ALL(used || extra)
    LOOP
      CONTINUE WHEN m.stays IS NULL;
      PERFORM api.hand_over(m.id, m.stays);
      extra := extra || m.id;
    END LOOP;
  END IF;
  -- A pending payment the bank no longer lists was cancelled, or booked as something else.
  extra := extra || ARRAY(SELECT id FROM transactions WHERE account_id = p_acc AND is_pending AND id <> ALL(used || extra) AND booked_at >= least(lo, full_from));
  PERFORM api.drop_transactions(extra);

  -- An id another payment holds (a bank that repeats its references) gets an ending of its own; the next list finds
  -- the row by its text.
  SELECT array_agg(ROW(y.ord, y.id, y.ids, y.day, y.amount, y.currency, y.descr, y.cp, y.pending, y.known)::api.bank_in ORDER BY y.ord) INTO inc FROM (
    SELECT x.*, CASE WHEN starts_with(t.external_id, x.ext || '~') THEN t.external_id
      WHEN row_number() OVER (PARTITION BY x.ext ORDER BY coalesce(t.external_id = x.ext, false) DESC, x.ord) > 1
        OR EXISTS (SELECT 1 FROM transactions h WHERE h.account_id = p_acc AND h.external_id = x.ext AND h.id <> ALL(used)) THEN x.ext || '~' || gen_random_uuid()
      ELSE x.ext END AS id
    FROM unnest(inc) x LEFT JOIN transactions t ON t.id = got[x.ord]) y;
  flipped := ARRAY(SELECT t.id FROM unnest(inc) x JOIN transactions t ON t.id = got[x.ord] WHERE x.known AND t.amount * x.amount < 0 AND NOT 'amount' = ANY(t.edited));
  -- Freed first, so two rows can swap their ids.
  UPDATE transactions t SET external_id = 'sync-' || t.id FROM unnest(inc) x WHERE t.id = got[x.ord] AND t.external_id <> x.ext;
  UPDATE transactions t SET external_id = v.ext, is_pending = v.pending, import_id = NULL, also_in = array_remove(t.also_in || t.import_id, NULL), booked_at = v.day, amount = v.amount,
    description = v.descr, counterparty = v.cp, direction_unknown = v.unknown, bank_values = v.bank
  FROM (
    SELECT o.id, x.ext, x.pending, s.amount AS listed,
      CASE WHEN 'booked_at' = ANY(o.edited) THEN o.booked_at ELSE x.day END AS day,
      CASE WHEN 'amount' = ANY(o.edited) THEN o.amount ELSE s.amount END AS amount,
      CASE WHEN 'description' = ANY(o.edited) THEN o.description ELSE coalesce(x.descr, o.description) END AS descr,
      CASE WHEN 'counterparty' = ANY(o.edited) THEN o.counterparty ELSE coalesce(x.cp, o.counterparty) END AS cp,
      -- A row that a statement has too got its direction from there.
      NOT x.known AND NOT 'amount' = ANY(o.edited) AND o.amount > 0 AND (o.direction_unknown OR (old_rows AND b.synced AND o.also_in = '{}')) AS unknown,
      CASE WHEN o.edited <> '{}' THEN (SELECT jsonb_object_agg(f, CASE f WHEN 'booked_at' THEN to_jsonb(x.day) WHEN 'amount' THEN to_jsonb(s.amount)
        WHEN 'description' THEN to_jsonb(coalesce(x.descr, b.descr)) ELSE to_jsonb(coalesce(x.cp, b.cp)) END) FROM unnest(o.edited) f)
        || CASE WHEN NOT x.known AND o.bank_values ? 'direction_unknown' THEN '{"direction_unknown": true}' ELSE '{}' END::jsonb END AS bank
    FROM unnest(inc) x JOIN transactions o ON o.id = got[x.ord] CROSS JOIN LATERAL api.bank_side(o) b
    -- A direction known before stays when the bank doesn't say it this time.
    CROSS JOIN LATERAL (SELECT CASE WHEN x.known OR b.amount > 0 THEN x.amount ELSE -abs(x.amount) END AS amount) s
  ) v
  WHERE t.id = v.id AND (t.external_id, t.is_pending, t.import_id, t.booked_at, t.amount, t.description, t.counterparty, t.direction_unknown, t.bank_values)
    IS DISTINCT FROM (v.ext, v.pending, NULL::bigint, v.day, v.amount, v.descr, v.cp, v.unknown, v.bank);
  IF cardinality(flipped) > 0 THEN PERFORM api.sign_changed(flipped); END IF;
  PERFORM api.costs_follow(used);
  INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, is_pending, direction_unknown)
  SELECT p_acc, x.ext, x.day, x.amount, x.currency, x.descr, x.cp, x.pending, NOT x.known FROM unnest(inc) x WHERE got[x.ord] IS NULL;

  IF full_from IS NOT NULL AND (acc->>'sync_version')::int >= 2 THEN UPDATE accounts SET sync_version = 2 WHERE id = p_acc AND sync_version <> 2;
  ELSIF (acc->>'sync_version')::int = 1 THEN UPDATE accounts SET sync_version = 1 WHERE id = p_acc AND sync_version = 2; END IF;
  RETURN n - cardinality(tomb);
END $$;

-- One account of a sync batch without leva: banks still list payments from before 2026 in them, or by now in euros.
CREATE OR REPLACE FUNCTION api.no_leva_account(acc jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT acc || jsonb_build_object('currency', api.no_leva(acc->>'currency'))
    || CASE WHEN jsonb_typeof(acc->'balance') = 'object' THEN jsonb_build_object('balance', api.no_leva(acc->'balance', 'amount', dflt => acc->>'currency')) ELSE '{}' END
    || (SELECT coalesce(jsonb_object_agg(k, (SELECT coalesce(jsonb_agg(CASE k WHEN 'holdings' THEN api.no_leva_holding(e.v) ELSE api.no_leva(e.v, 'amount', dflt => acc->>'currency') END ORDER BY e.o), '[]')
          FROM jsonb_array_elements(acc->k) WITH ORDINALITY AS e(v, o))), '{}')
        FROM unnest(ARRAY['transactions', 'holdings', 'income']) k WHERE jsonb_typeof(acc->k) = 'array')
$$;

-- Store one sync batch from a bank (Enable Banking) or a platform (the user's own read-only keys, server/connections/).
-- Amounts in leva are stored, and compared with what is there, in euros.
-- Also the batch writer of the test fixtures. Shape:
-- { provider, connection: {external_id, name, institution?, country?},
--   accounts: [{ external_id, name, kind, currency, iban?,
--                balance?: {amount, currency, as_of?},
--                replace_holdings?: bool, holdings?: [{ asset: {symbol, name, asset_class, currency, isin?, price_source?, price_symbol?},
--                                                      quantity, avg_cost?, cost_currency?, provider_price?, provider_price_currency?,
--                                                      provider_value?, provider_value_currency? }],
--                transactions?: [{external_id, old_ids?, booked_at, amount, currency, description?, counterparty?, is_pending?, direction_known?}],
--                complete_from?: the day from which transactions is every payment the bank has,
--                sync_version?: 2 = read to the end, 1 = cut short (api.store_bank_rows),
--                income?: [{external_id, kind, amount, currency, paid_at, symbol?, asset_class?}] }],
--   prices?: [{ symbol, asset_class, price, currency, change_24h_pct? }],
--   hidden_accounts?: [external_id], ignore_counterparties?: [name] }
CREATE OR REPLACE FUNCTION api.i_sync__store(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  prov text := api.req_text(p, 'provider', 30);
  conn jsonb := p->'connection';
  conn_id bigint;
  acc jsonb; acc_id bigint;
  h jsonb; aid bigint;
  pr jsonb;
  n_tx int := 0; n_h int := 0; n_inc int := 0; tmp int;
  keep_ids bigint[];
  was_revoked boolean;
BEGIN
  -- A platform whose key was removed (credentials.delete) comes back with a new key: show its accounts again.
  SELECT status = 'revoked' INTO was_revoked FROM connections WHERE provider = prov AND external_id = conn->>'external_id';
  IF prov <> 'enable_banking' AND was_revoked THEN
    UPDATE accounts SET is_hidden = false, updated_at = now()
    WHERE connection_id = (SELECT id FROM connections WHERE provider = prov AND external_id = conn->>'external_id');
  END IF;
  INSERT INTO connections (provider, external_id, name, institution, country, consent_expires_at, status, last_synced_at, last_error, updated_at)
  VALUES (prov, api.req_text(conn, 'external_id', 200), api.req_text(conn, 'name', 120), api.opt_text(conn, 'institution', 120),
    api.opt_text(conn, 'country', 2), nullif(conn->>'consent_expires_at', '')::timestamptz, 'active', now(), NULL, now())
  ON CONFLICT (user_id, provider, external_id) DO UPDATE SET
    name = EXCLUDED.name, institution = coalesce(EXCLUDED.institution, connections.institution),
    country = coalesce(EXCLUDED.country, connections.country),
    consent_expires_at = coalesce(EXCLUDED.consent_expires_at, connections.consent_expires_at),
    status = 'active', last_synced_at = now(), last_error = NULL, retry_after = NULL, updated_at = now()
  RETURNING id INTO conn_id;

  -- Accounts the bank lists but does not share (PSD2 "resource unknown"): hidden, and no longer fetched.
  UPDATE accounts SET is_hidden = true, updated_at = now()
  WHERE connection_id = conn_id AND external_id IN (SELECT jsonb_array_elements_text(coalesce(p->'hidden_accounts', '[]')));

  FOR acc IN SELECT api.no_leva_account(x) FROM jsonb_array_elements(coalesce(p->'accounts', '[]')) x LOOP
    -- A bank reconnected after its consent expired comes back as a new session with new account ids.
    -- The same account (same bank, currency and IBAN; without an IBAN: same name on an old consent) moves
    -- to the new consent and keeps its history, so nothing is fetched or counted twice. Only the IBAN's last 4
    -- characters are kept, and one IBAN can hold several currencies (Revolut): hence bank and currency.
    IF prov = 'enable_banking' AND NOT EXISTS (SELECT 1 FROM accounts WHERE connection_id = conn_id AND external_id = acc->>'external_id') THEN
      -- Disconnect hid the accounts; connecting the bank again shows them again.
      UPDATE accounts SET connection_id = conn_id, external_id = acc->>'external_id', updated_at = now(),
        is_hidden = is_hidden AND NOT EXISTS (SELECT 1 FROM connections c3 WHERE c3.id = accounts.connection_id AND c3.status = 'revoked')
      WHERE id = (
        SELECT a2.id FROM accounts a2 JOIN connections c2 ON c2.id = a2.connection_id
        WHERE c2.provider = 'enable_banking' AND c2.id <> conn_id
          AND a2.currency = api.currency(acc, 'currency')
          AND lower(coalesce(c2.institution, c2.name)) = lower(coalesce(conn->>'institution', conn->>'name'))
          AND CASE WHEN nullif(acc->>'iban', '') IS NOT NULL
                THEN a2.iban = api.short_iban(acc->>'iban')
                ELSE a2.iban IS NULL AND c2.status <> 'active' AND a2.name = acc->>'name' END
        ORDER BY a2.name = acc->>'name' DESC, a2.id LIMIT 1);
    END IF;
    INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban)
    VALUES (conn_id, api.req_text(acc, 'external_id', 200), api.req_text(acc, 'name', 120), coalesce(nullif(acc->>'kind', ''), 'bank'),
      api.currency(acc, 'currency'), api.short_iban(api.opt_text(acc, 'iban', 40)))
    ON CONFLICT (connection_id, external_id) DO UPDATE SET
      currency = EXCLUDED.currency, iban = coalesce(EXCLUDED.iban, accounts.iban), updated_at = now()
    RETURNING id INTO acc_id;

    IF acc ? 'balance' AND acc->'balance' IS NOT NULL AND jsonb_typeof(acc->'balance') = 'object' THEN
      DELETE FROM balance_snapshots WHERE account_id = acc_id AND as_of > current_date; -- as in roll_balance
      INSERT INTO balance_snapshots (account_id, as_of, amount, currency)
      VALUES (acc_id, coalesce(nullif(acc->'balance'->>'as_of', '')::date, current_date), (acc->'balance'->>'amount')::numeric,
        upper(coalesce(acc->'balance'->>'currency', acc->>'currency')))
      ON CONFLICT (account_id, as_of) DO UPDATE SET amount = EXCLUDED.amount, currency = EXCLUDED.currency;
    END IF;

    IF jsonb_typeof(acc->'holdings') = 'array' THEN
      keep_ids := ARRAY[]::bigint[];
      FOR h IN SELECT * FROM jsonb_array_elements(acc->'holdings') LOOP
        aid := api.resolve_asset(jsonb_build_object('asset', h->'asset'), true); -- the platform's own data
        PERFORM api.store_holding(acc_id, aid, (h->>'quantity')::numeric, nullif(h->>'avg_cost', '')::numeric, upper(nullif(h->>'cost_currency', '')),
          nullif(h->>'provider_price', '')::numeric, upper(nullif(h->>'provider_price_currency', '')),
          nullif(h->>'provider_value', '')::numeric, upper(nullif(h->>'provider_value_currency', '')), aid = ANY (keep_ids));
        keep_ids := keep_ids || aid;
        -- ETFs and stocks have no free price feed (Twelve Data is off): the platform's live price
        -- (Trading 212, IBKR) is their market price, so Markets, alerts and history see it too.
        -- Only a real market quote goes into a shared asset's price (security audit, 04.11.2026): Trading 212
        -- and IBKR quotes of stocks and ETFs. Other platforms' "prices" are worked out from one person's
        -- position (eToro: value / units, copy trading), so they only price the user's own private asset;
        -- the holding keeps its provider price either way.
        -- A shared asset takes the quote only when it is plausibly the same listing (security audit run-2, lead #9:
        -- Trading 212 drops the exchange from the ticker, so "BP" in London and "BP" in New York are one symbol):
        -- the quote's currency is the asset's, the ISINs don't disagree, and it is within 30% of a price stored in
        -- the last 3 days. Otherwise only the user's own holding keeps the provider price.
        IF nullif(h->>'provider_price', '') IS NOT NULL AND (h->>'provider_price')::numeric > 0
           AND EXISTS (SELECT 1 FROM assets a WHERE a.id = aid AND (a.price_source IN ('provider', 'twelvedata')
               -- A price typed by hand (assets.set_price) holds until the platform brings one that has an exchange rate, as with a file.
               OR (a.price_source = 'manual' AND a.owner_user_id = api.uid() AND api.to_eur((h->>'provider_price')::numeric,
                 upper(coalesce(nullif(h->>'provider_price_currency', ''), nullif(h->'asset'->>'currency', ''), 'EUR'))) > 0))
             AND (a.owner_user_id = api.uid() OR (prov IN ('trading212', 'ibkr') AND a.asset_class IN ('stock', 'etf')
               AND upper(coalesce(nullif(h->>'provider_price_currency', ''), nullif(h->'asset'->>'currency', ''), 'EUR')) = upper(a.currency)
               AND (a.isin IS NULL OR nullif(h->'asset'->>'isin', '') IS NULL OR upper(a.isin) = upper(h->'asset'->>'isin'))
               AND NOT EXISTS (SELECT 1 FROM prices_latest pl WHERE pl.asset_id = a.id AND pl.updated_at > now() - interval '3 days'
                 AND upper(pl.currency) = upper(a.currency) AND pl.price > 0
                 AND (h->>'provider_price')::numeric NOT BETWEEN pl.price * 0.7 AND pl.price * 1.3)))) THEN
          PERFORM api.store_price(aid, (h->>'provider_price')::numeric,
            upper(coalesce(nullif(h->>'provider_price_currency', ''), nullif(h->'asset'->>'currency', ''), 'EUR')), NULL, prov);
        END IF;
        n_h := n_h + 1;
      END LOOP;
      IF coalesce((acc->>'replace_holdings')::boolean, true) THEN
        DELETE FROM holdings WHERE account_id = acc_id AND NOT (asset_id = ANY (keep_ids));
      END IF;
    END IF;

    IF jsonb_typeof(acc->'transactions') = 'array' THEN
      n_tx := n_tx + api.store_bank_rows(acc_id, acc, ARRAY(SELECT lower(x) FROM jsonb_array_elements_text(coalesce(p->'ignore_counterparties', '[]')) x));
    END IF;

    IF jsonb_typeof(acc->'income') = 'array' THEN
      FOR h IN SELECT * FROM jsonb_array_elements(acc->'income') LOOP
        aid := NULL;
        IF nullif(h->>'symbol', '') IS NOT NULL THEN
          SELECT id INTO aid FROM assets WHERE symbol = upper(h->>'symbol') AND (nullif(h->>'asset_class', '') IS NULL OR asset_class = h->>'asset_class')
          ORDER BY (owner_user_id IS NOT NULL) DESC, id LIMIT 1; -- the user's own asset first, then the shared one
        END IF;
        INSERT INTO investment_income (account_id, asset_id, external_id, kind, amount, currency, paid_at)
        VALUES (acc_id, aid, left(h->>'external_id', 200), coalesce(nullif(h->>'kind', ''), 'dividend'), (h->>'amount')::numeric,
          upper(h->>'currency'), (h->>'paid_at')::date)
        ON CONFLICT (account_id, external_id) DO NOTHING;
        GET DIAGNOSTICS tmp = ROW_COUNT;
        n_inc := n_inc + tmp;
      END LOOP;
    END IF;
  END LOOP;

  -- An old bank consent whose accounts all moved to this one is closed (history stays with the accounts).
  IF prov = 'enable_banking' THEN
    UPDATE connections c SET status = 'revoked', last_error = NULL, updated_at = now()
    WHERE c.provider = 'enable_banking' AND c.id <> conn_id AND c.status <> 'revoked'
      AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.connection_id = c.id);
  END IF;

  -- Platform-supplied market prices (Binance's public tickers) → prices_latest of the shared assets.
  FOR pr IN SELECT api.no_leva(x, 'price', digits => 8) FROM jsonb_array_elements(coalesce(p->'prices', '[]')) x LOOP
    aid := NULL;
    SELECT id INTO aid FROM assets WHERE symbol = upper(pr->>'symbol') AND asset_class = pr->>'asset_class' AND owner_user_id IS NULL;
    IF aid IS NOT NULL AND (SELECT price_source FROM assets WHERE id = aid) IN ('binance', 'provider') THEN
      PERFORM api.store_price(aid, (pr->>'price')::numeric, upper(pr->>'currency'), nullif(pr->>'change_24h_pct', '')::numeric, prov);
    END IF;
  END LOOP;

  -- Rules only for the rows this save created (one save is one database transaction, so they share now()).
  PERFORM api.apply_category_rules(ARRAY(SELECT id FROM transactions WHERE created_at = now() AND category_source IS NULL));
  RETURN jsonb_build_object('ok', true, 'connection_id', conn_id, 'transactions', n_tx, 'holdings', n_h, 'income', n_inc);
END $$;

-- Tables are schema-qualified: the SECURITY DEFINER price jobs call this with search_path = pg_catalog, pg_temp.
CREATE OR REPLACE FUNCTION api.store_price(aid bigint, pr numeric, cur text, chg numeric, src text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.prices_latest (asset_id, price, currency, change_24h_pct, source, updated_at)
  VALUES (aid, pr, cur, chg, src, now())
  ON CONFLICT (asset_id) DO UPDATE SET price = EXCLUDED.price, currency = EXCLUDED.currency,
    change_24h_pct = EXCLUDED.change_24h_pct, source = EXCLUDED.source, updated_at = now();
  INSERT INTO public.price_history (asset_id, day, close, currency) VALUES (aid, current_date, pr, cur)
  ON CONFLICT (asset_id, day) DO UPDATE SET close = EXCLUDED.close, currency = EXCLUDED.currency;
$$;

-- { provider, external_id, error, expired?, retry_after_hours? }: a failed sync. expired → status 'expired' (the
-- consent is gone). retry_after_hours (the bank's daily limit for unattended reads, Enable Banking
-- ASPSP_RATE_LIMIT_EXCEEDED) → the scheduled sync skips this consent until then; the user's Sync button doesn't.
CREATE OR REPLACE FUNCTION api.i_sync__error(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  st text := CASE WHEN coalesce((p->>'expired')::boolean, false) THEN 'expired' ELSE 'error' END;
  wait int := least(greatest(coalesce(nullif(p->>'retry_after_hours', '')::int, 0), 0), 24);
BEGIN
  UPDATE connections SET status = st, last_error = left(p->>'error', 500), updated_at = now(),
    retry_after = CASE WHEN wait > 0 THEN now() + make_interval(hours => wait) ELSE retry_after END
  WHERE provider = p->>'provider' AND external_id = p->>'external_id';
  RETURN jsonb_build_object('ok', true);
END $$;

-- Active bank consents with each account's last booked date (for incremental fetches): the bank's own day, not one the
-- user typed or a merged statement brought. needs_full_read: read everything the bank has once (accounts.sync_version).
-- Hidden accounts are skipped: the user hid them, or the bank does not share them (un-hide one to fetch it again).
CREATE OR REPLACE FUNCTION api.i_connections__bank_sessions(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('days_back', 90, 'items', coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'session_id', c.external_id, 'name', c.name, 'institution', c.institution, 'country', c.country,
    'status', c.status, 'consent_expires_at', c.consent_expires_at, 'retry_after', c.retry_after,
    'accounts', coalesce((SELECT jsonb_agg(jsonb_build_object('uid', a.external_id, 'name', a.name, 'currency', a.currency, 'iban', a.iban,
        'last_booked', (SELECT max(b.day) FROM transactions t CROSS JOIN LATERAL api.bank_side(t) b
          WHERE t.account_id = a.id AND NOT t.is_pending AND b.synced AND b.day <= current_date),
        'needs_full_read', a.sync_version < 2,
        -- read successfully before: a later "unknown account" from the bank is a temporary refusal, not "not shared"
        'synced_before', EXISTS (SELECT 1 FROM balance_snapshots b WHERE b.account_id = a.id)
          OR EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = a.id)))
      FROM accounts a WHERE a.connection_id = c.id AND NOT a.is_hidden), '[]')
  )), '[]'))
  FROM connections c
  WHERE c.provider = 'enable_banking' AND c.status IN ('active', 'error')
    AND (nullif(p->>'id', '') IS NULL OR c.id = (p->>'id')::bigint)
$$;

-- Every bank consent the user ever had (also expired, replaced and disconnected ones): delete-all closes them
-- all at Enable Banking (closing one that is already over just answers "closed").
CREATE OR REPLACE FUNCTION api.i_connections__bank_consents(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('session_id', external_id) ORDER BY id), '[]'))
  FROM connections WHERE provider = 'enable_banking'
$$;

-- Disconnect: keep the history, stop syncing (status revoked; the accounts are hidden from totals). The local
-- server forgets the platform key or closes the bank consent first.
CREATE OR REPLACE FUNCTION api.i_connections__revoke(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE prov text := api.req_text(p, 'provider', 30); ext text := nullif(p->>'external_id', '');
BEGIN
  UPDATE accounts SET is_hidden = true, updated_at = now()
  WHERE connection_id IN (SELECT id FROM connections WHERE provider = prov AND provider NOT IN ('manual', 'import')
    AND (ext IS NULL OR external_id = ext));
  UPDATE connections SET status = 'revoked', updated_at = now()
  WHERE provider = prov AND provider NOT IN ('manual', 'import') AND (ext IS NULL OR external_id = ext);
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------------------
-- Usage counters: daily caps on AI calls, so a loop or a mistake can't spend the user's own AI credit.
-- (The paid plans were removed with the move to a free, local app on 13.12.2026: nothing else is limited.)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS api.month_used(text);

-- { kind } → counts one use of something limited for the signed-in user, or fails quota_reached:<kind>
-- The local server calls it before each AI call.
--   assistant 100 a day · import 30 a day · transcribe 60 a day · categorize (one call, up to 60 rows) 200 a day
--   monthly_report 5 a day
-- ---------------------------------------------------------------------------
-- Daily AI limits (14.12.2026, self-hosted): guardrails on the user's own AI credit, not a plan. Defaults below;
-- the user changes assistant / import / categorize in Settings → AI (setting ai_limits), and when one is reached
-- the app asks before going on: usage.allow_more lifts that kind for the rest of the day (setting ai_limit_bypass
-- = { kind: 'YYYY-MM-DD' }). The background jobs respect the same limits and never lift them.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION api.usage_default(k text) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT l.lim FROM (VALUES ('assistant', 100), ('import', 30), ('transcribe', 60), ('categorize', 200), ('monthly_report', 5)) l(kind, lim)
  WHERE l.kind = k
$$;

CREATE OR REPLACE FUNCTION api.usage_limit(k text) RETURNS int
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN k IN ('assistant', 'import', 'categorize')
    THEN coalesce((api.setting('ai_limits') ->> k)::int, api.usage_default(k)) ELSE api.usage_default(k) END
$$;

CREATE OR REPLACE FUNCTION api.usage_today() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT to_char(date_trunc('day', now()), 'YYYY-MM-DD') $$;

CREATE OR REPLACE FUNCTION api.i_usage__take(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE k text := api.req_text(p, 'kind', 20); lim int := api.usage_limit(k); used int; lifted boolean;
BEGIN
  IF lim IS NULL THEN PERFORM api.fail('invalid_action'); END IF;
  INSERT INTO usage_counters (kind, bucket, n) VALUES (k, date_trunc('day', now()), 1)
  ON CONFLICT (user_id, kind, bucket) DO UPDATE SET n = usage_counters.n + 1
  RETURNING n INTO used;
  lifted := coalesce(api.setting('ai_limit_bypass') ->> k = api.usage_today(), false);
  IF used > lim AND NOT lifted THEN PERFORM api.fail('quota_reached:' || k); END IF;
  DELETE FROM usage_counters WHERE bucket < now() - interval '2 days';
  RETURN jsonb_build_object('ok', true, 'used', used, 'limit', lim, 'lifted', lifted);
END $$;

-- Settings → AI: today's use and the limits.
CREATE OR REPLACE FUNCTION api.f_usage__status(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('kinds', jsonb_agg(jsonb_build_object(
    'kind', k, 'used', coalesce((SELECT n FROM usage_counters WHERE kind = k AND bucket = date_trunc('day', now())), 0),
    'limit', api.usage_limit(k), 'default', api.usage_default(k),
    'lifted_today', coalesce(api.setting('ai_limit_bypass') ->> k = api.usage_today(), false)) ORDER BY o))
  FROM unnest(ARRAY['assistant', 'import', 'categorize']) WITH ORDINALITY u(k, o)
$$;

-- { limits: { assistant?, import?, categorize? } }: 1 to 10000 a day; null = the default.
CREATE OR REPLACE FUNCTION api.f_usage__set_limits(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE l jsonb := coalesce(p -> 'limits', '{}'); k text; v jsonb; out jsonb := coalesce(api.setting('ai_limits'), '{}');
BEGIN
  IF jsonb_typeof(l) <> 'object' THEN PERFORM api.fail('invalid_input'); END IF;
  FOR k, v IN SELECT * FROM jsonb_each(l) LOOP
    IF k NOT IN ('assistant', 'import', 'categorize') THEN PERFORM api.fail('invalid_action'); END IF;
    IF v IS NULL OR v = 'null' THEN out := out - k;
    ELSIF jsonb_typeof(v) <> 'number' OR (v #>> '{}')::numeric NOT BETWEEN 1 AND 10000 OR (v #>> '{}')::numeric % 1 <> 0 THEN
      PERFORM api.fail('invalid_limit:' || k);
    ELSE out := out || jsonb_build_object(k, (v #>> '{}')::int); END IF;
  END LOOP;
  INSERT INTO user_settings (key, value) VALUES ('ai_limits', out)
  ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN api.f_usage__status('{}');
END $$;

-- The user agreed to go past today's limit of one kind (the app asks first); it resets tomorrow.
CREATE OR REPLACE FUNCTION api.f_usage__allow_more(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE k text := api.req_text(p, 'kind', 20);
BEGIN
  IF k NOT IN ('assistant', 'import', 'categorize') THEN PERFORM api.fail('invalid_action'); END IF;
  INSERT INTO user_settings (key, value) VALUES ('ai_limit_bypass', jsonb_build_object(k, api.usage_today()))
  ON CONFLICT (user_id, key) DO UPDATE SET value = user_settings.value || EXCLUDED.value, updated_at = now();
  RETURN api.f_usage__status('{}');
END $$;

DROP FUNCTION IF EXISTS api.i_connections__get(jsonb);
-- Platform keys live in the local server's encrypted connections.json now, never in the database.
DROP FUNCTION IF EXISTS api.i_credentials__list(jsonb);
DROP FUNCTION IF EXISTS api.i_credentials__secrets(jsonb);
DROP FUNCTION IF EXISTS api.i_credentials__set(jsonb);
DROP FUNCTION IF EXISTS api.i_credentials__delete(jsonb);
DROP FUNCTION IF EXISTS api.platform_provider(jsonb);

DROP FUNCTION IF EXISTS api.norm_email(jsonb);
DROP FUNCTION IF EXISTS api.use_auth_token(text, text);
DROP FUNCTION IF EXISTS api.app_link(text, text);

-- ---------------------------------------------------------------------------
-- Demo data (phase 5 onboarding, 08.11.2026): "Try with demo data" fills an EMPTY account with three months of
-- realistic sample data, so a new user (or a demo for a partner) sees every page working; "Remove demo data"
-- deletes exactly what it added. The demo's bank and broker are connections of kind 'import' (never synced).
-- Its assets are private (or the shared known coins and gold), so no shared asset is created. What else it
-- adds (plan, goal, recurring investment, budgets, net-worth history) is recorded in the setting demo_data.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION api.demo_account_empty() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM connections WHERE provider <> 'manual')
     AND NOT EXISTS (SELECT 1 FROM transactions)
     AND NOT EXISTS (SELECT 1 FROM holdings)
     AND NOT EXISTS (SELECT 1 FROM goals)
     AND NOT EXISTS (SELECT 1 FROM recurring_investments)
$$;

-- { loaded, can_load } for the onboarding and Settings.
CREATE OR REPLACE FUNCTION api.f_demo__status(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('loaded', api.setting('demo_data') IS NOT NULL AND api.setting('demo_data') <> 'null'::jsonb,
    'can_load', (api.setting('demo_data') IS NULL OR api.setting('demo_data') = 'null'::jsonb) AND api.demo_account_empty())
$$;

-- The welcome guide and the getting-started checklist on the dashboard. While the demo is loaded the checklist
-- is not shown (the demo would tick it), so its items only ever count the user's own data.
CREATE OR REPLACE FUNCTION api.f_onboarding__status(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'demo', api.f_demo__status('{}'),
    'state', coalesce(nullif(api.setting('onboarding'), 'null'::jsonb), '{}'::jsonb),
    'empty', api.demo_account_empty(),
    'checklist', jsonb_build_object(
      'source', EXISTS (SELECT 1 FROM connections WHERE provider <> 'manual') OR EXISTS (SELECT 1 FROM transactions),
      'investment', EXISTS (SELECT 1 FROM holdings),
      'goal_or_budget', EXISTS (SELECT 1 FROM goals) OR EXISTS (SELECT 1 FROM categories WHERE monthly_budget IS NOT NULL),
      'assistant', EXISTS (SELECT 1 FROM chat_messages WHERE role = 'user')))
$$;

CREATE OR REPLACE FUNCTION api.demo_category(nm text) RETURNS bigint
LANGUAGE sql STABLE AS $$ SELECT id FROM categories WHERE name = nm LIMIT 1 $$;

-- The monthly report without an AI: the sections the real one has (Monthly Report's prompt), written from the month's
-- stats and the detected subscriptions, in the owner's language. For the demo data (sample) its last line says so.
DROP FUNCTION IF EXISTS api.demo_report(jsonb);
CREATE OR REPLACE FUNCTION api.demo_report(st jsonb, sample boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  per text := st->>'period';
  prev text := to_char(api.month_start(st->>'period') - interval '1 month', 'YYYY-MM');
  m_end date := (api.month_start(st->>'period') + interval '1 month')::date;
  inc numeric := coalesce((st->'cashflow'->>'income_eur')::numeric, 0);
  exp numeric := coalesce((st->'cashflow'->>'expenses_eur')::numeric, 0);
  pexp numeric := (st->'previous_cashflow'->>'expenses_eur')::numeric;
  nw0 numeric := (st->>'net_worth_start_eur')::numeric;
  nw1 numeric := (st->>'net_worth_end_eur')::numeric;
  md text; r jsonb; limits int; over int; lines text := ''; amt numeric; pamt numeric; s record;
BEGIN
  md := api.tpl('demo.r.summary') || E'\n'
    || api.tpl('demo.r.income', jsonb_build_object('amount', api.fmt_money(inc))) || E'\n'
    || CASE WHEN coalesce(pexp, 0) = 0 THEN api.tpl('demo.r.spent', jsonb_build_object('amount', api.fmt_money(exp)))
            ELSE api.tpl(CASE WHEN exp <= pexp THEN 'demo.r.spentLess' ELSE 'demo.r.spentMore' END, jsonb_build_object(
              'amount', api.fmt_money(exp), 'diff', api.fmt_money(abs(exp - pexp)))) END || E'\n'
    || api.tpl('demo.r.saved', jsonb_build_object('amount', api.fmt_money(inc - exp),
         'pct', api.fmt_num(CASE WHEN inc > 0 THEN round((inc - exp) / inc * 100) ELSE 0 END, 0)));
  IF nw1 IS NOT NULL THEN
    md := md || E'\n' || api.tpl('demo.r.networth', jsonb_build_object('amount', api.fmt_money(nw1),
      'change', CASE WHEN coalesce(nw0, 0) = 0 THEN '-' ELSE (CASE WHEN nw1 >= nw0 THEN '+' ELSE '−' END)
        || api.fmt_num(abs(round((nw1 - nw0) / nw0 * 100, 1)), 1) || '%' END));
  END IF;

  -- Top expense categories with their budgets, and every other one that went over its limit
  md := md || E'\n\n' || api.tpl('demo.r.where') || E'\n' || api.tpl('demo.r.tableHead') || E'\n|---|---:|---:|';
  FOR r IN SELECT q.x FROM (
      SELECT x, row_number() OVER (ORDER BY (x->>'spent_eur')::numeric DESC) AS rn FROM jsonb_array_elements(coalesce(st->'by_category', '[]')) x
      WHERE x->>'kind' = 'expense' AND (x->>'spent_eur')::numeric > 0) q
    WHERE q.rn <= 6 OR (q.x->>'spent_eur')::numeric > nullif((q.x->>'budget_eur')::numeric, 0) ORDER BY q.rn LOOP
    md := md || E'\n| ' || api.seed_name(r->>'name') || ' | ' || api.fmt_money((r->>'spent_eur')::numeric) || ' | '
      || CASE WHEN coalesce((r->>'budget_eur')::numeric, 0) = 0 THEN '-'
              WHEN (r->>'spent_eur')::numeric > (r->>'budget_eur')::numeric
                THEN api.tpl('demo.r.over', jsonb_build_object('budget', api.fmt_money((r->>'budget_eur')::numeric)))
              ELSE api.fmt_money((r->>'budget_eur')::numeric) END || ' |';
  END LOOP;
  SELECT count(*) FILTER (WHERE lim > 0), count(*) FILTER (WHERE lim > 0 AND spent > lim) INTO limits, over FROM (
    SELECT (x->>'budget_eur')::numeric AS lim, (x->>'spent_eur')::numeric AS spent
    FROM jsonb_array_elements(coalesce(st->'by_category', '[]')) x WHERE x->>'kind' = 'expense') q;
  IF limits > 0 AND over = 0 THEN md := md || E'\n\n' || api.tpl('demo.r.budgetsKept'); END IF;

  -- Investments
  IF jsonb_array_length(coalesce(st->'invested', '[]')) + jsonb_array_length(coalesce(st->'missed_investments', '[]')) > 0 THEN
    md := md || E'\n\n' || api.tpl('demo.r.investments');
    FOR r IN SELECT x FROM jsonb_array_elements(coalesce(st->'invested', '[]')) x LOOP
      md := md || E'\n' || api.tpl('demo.r.invDone', jsonb_build_object('name', r->>'name',
        'amount', api.fmt_money((r->>'amount')::numeric, coalesce(r->>'currency', 'EUR'))));
    END LOOP;
    FOR r IN SELECT x FROM jsonb_array_elements(coalesce(st->'missed_investments', '[]')) x LOOP
      md := md || E'\n' || api.tpl('demo.r.invMissed', jsonb_build_object('name', r #>> '{}'));
    END LOOP;
  END IF;

  -- Goals
  IF jsonb_array_length(coalesce(st->'goals', '[]')) > 0 THEN
    md := md || E'\n\n' || api.tpl('demo.r.goals');
    FOR r IN SELECT x FROM jsonb_array_elements(st->'goals') x LOOP
      md := md || E'\n' || api.tpl('demo.r.goal', jsonb_build_object('name', r->>'name',
        'current', api.fmt_money(coalesce((r->>'current')::numeric, 0), coalesce(r->>'currency', 'EUR')),
        'target', api.fmt_money((r->>'target_amount')::numeric, coalesce(r->>'currency', 'EUR')),
        'pct', api.fmt_num(least(round(coalesce((r->>'progress_pct')::numeric, 0)), 100), 0)));
    END LOOP;
  END IF;

  -- Worth a look: a subscription that got dearer by the month's end, what regular bills cost, the category that
  -- moved most against the month before, money between own accounts not yet confirmed as a transfer
  FOR s IN SELECT display_name, prev_amount, last_amount FROM detected_subscriptions
           WHERE price_changed_at IS NOT NULL AND price_changed_at < m_end AND last_amount > prev_amount LOOP
    lines := lines || E'\n' || api.tpl('demo.r.priceUp', jsonb_build_object('name', s.display_name,
      'new', api.fmt_money(s.last_amount), 'old', api.fmt_money(s.prev_amount), 'year', api.fmt_money((s.last_amount - s.prev_amount) * 12)));
  END LOOP;
  SELECT round(sum(t.flow_eur), 2) INTO amt FROM api.v_transactions t
  WHERE t.flow = 'expense' AND NOT t.is_pending AND t.booked_at >= api.month_start(per) AND t.booked_at < m_end
    AND api.merchant_key(t.counterparty, t.description) IN (SELECT merchant_key FROM detected_subscriptions);
  IF coalesce(amt, 0) > 0 THEN
    lines := lines || E'\n' || api.tpl('demo.r.subsTotal', jsonb_build_object('amount', api.fmt_money(amt)));
  END IF;
  SELECT c.name, x.a, x.b INTO s FROM (
    SELECT t.category_id,
      sum(t.flow_eur) FILTER (WHERE t.booked_at >= api.month_start(per)) a,
      sum(t.flow_eur) FILTER (WHERE t.booked_at < api.month_start(per)) b
    FROM api.v_transactions t
    WHERE NOT t.is_pending AND t.booked_at >= api.month_start(prev) AND t.booked_at < m_end AND t.category_kind = 'expense'
    GROUP BY 1) x JOIN categories c ON c.id = x.category_id
  WHERE x.a > 0 AND x.b > 0 AND abs(x.a - x.b) >= 1
  ORDER BY abs(x.a - x.b) DESC LIMIT 1;
  IF FOUND THEN
    lines := lines || E'\n' || api.tpl(CASE WHEN s.a < s.b THEN 'demo.r.catDown' ELSE 'demo.r.catUp' END, jsonb_build_object(
      'name', api.seed_name(s.name), 'amount', api.fmt_money(round(s.a, 2)), 'diff', api.fmt_money(round(abs(s.a - s.b), 2))));
  END IF;
  SELECT round(-sum(t.amount_eur), 2) INTO amt FROM api.transfer_candidates() c JOIN api.v_transactions t ON t.id = c.out_id
  WHERE t.booked_at >= api.month_start(per) AND t.booked_at < m_end;
  IF coalesce(amt, 0) > 0 THEN
    lines := lines || E'\n' || api.tpl('demo.r.transfer', jsonb_build_object('amount', api.fmt_money(amt)));
  END IF;
  IF lines <> '' THEN md := md || E'\n\n' || api.tpl('demo.r.look') || lines; END IF;

  RETURN md || E'\n\n' || api.tpl(CASE WHEN sample THEN 'demo.r.footer' ELSE 'demo.r.footerOwn' END);
END $$;

CREATE OR REPLACE FUNCTION api.f_demo__load(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  c_bank bigint; c_broker bigint; a_cur bigint; a_sav bigint; a_inv bigint; a_card bigint;
  etf bigint; btc bigint; eth bigint; gold bigint; sol bigint;
  car bigint; home bigint; studio bigint; pid bigint; per text; st jsonb;
  d date; i int; n int := 0; cnt int;
  ids jsonb := '{}'; budgets jsonb := '{}'; limits jsonb; r jsonb; cat bigint; old numeric; nw jsonb;
  lots jsonb := '[]'; watched jsonb := '[]'; alerts jsonb := '[]'; periods jsonb := '[]';
  groceries bigint := api.demo_category('Храна и супермаркет');
  food bigint := api.demo_category('Ресторанти и кафе');
  transport bigint := api.demo_category('Транспорт и гориво');
  housing bigint := api.demo_category('Жилище и наем');
  bills bigint := api.demo_category('Сметки и комунални');
  phone bigint := api.demo_category('Телефон и интернет');
  subs bigint := api.demo_category('Абонаменти');
  fun bigint := api.demo_category('Развлечения');
  salary bigint := api.demo_category('Заплата');
  invest bigint := api.demo_category('Инвестиции');
BEGIN
  IF api.setting('demo_data') IS NOT NULL AND api.setting('demo_data') <> 'null'::jsonb THEN PERFORM api.fail('demo_loaded'); END IF;
  IF NOT api.demo_account_empty() THEN PERFORM api.fail('demo_not_empty'); END IF;

  -- A bank with a current and a savings account
  INSERT INTO connections (provider, external_id, name, institution, country, status, last_synced_at)
  VALUES ('import', 'demo-bank', api.tpl('demo.bank'), api.tpl('demo.bank'), 'BG', 'active', now()) RETURNING id INTO c_bank;
  INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban)
  VALUES (c_bank, 'demo-current', api.tpl('demo.current'), 'bank', 'EUR', 'BG…0001') RETURNING id INTO a_cur;
  INSERT INTO accounts (connection_id, external_id, name, kind, currency, iban)
  VALUES (c_bank, 'demo-savings', api.tpl('demo.savings'), 'bank', 'EUR', 'BG…0002') RETURNING id INTO a_sav;

  -- Three months of transactions (fixed pattern, so every demo looks the same)
  FOR i IN 0..2 LOOP
    d := (date_trunc('month', current_date) - make_interval(months => i))::date;
    INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, category_id, category_source)
    -- The current month always opens with salary, rent, the phone bill, a shop and a dinner, on days already
    -- passed (all on the 1st, if that is today), so the demo never shows an empty month; the rest follow on their day.
    SELECT a_cur, 'demo-' || i || '-' || x.k,
      CASE WHEN i = 0 THEN d + least(x.day, extract(day FROM current_date)::int - 1) ELSE d + x.day END,
      x.amt, 'EUR', x.descr, x.who, x.cat, 'rule'
    FROM (VALUES
      ('salary', 4, 2800.00, api.tpl('demo.salary'), 'ACME Ltd.', salary),
      ('rent', 2, -650.00, api.tpl('demo.rent'), api.tpl('demo.landlord'), housing),
      ('power', 12, -64.30 - i * 3, 'Electricity', 'Energo-Pro', bills),
      ('phone', 1, -24.99, 'Mobile + internet', 'A1', phone),
      ('netflix', 17, -15.99, 'Netflix', 'Netflix', subs),
      ('spotify', 19, CASE WHEN i = 2 THEN -9.99 ELSE -10.99 END, 'Spotify', 'Spotify', subs),
      ('etf', 10, -200.00, api.tpl('demo.recurring'), api.tpl('demo.broker'), invest),
      ('g1', 3, -86.40 + i * 4, 'Lidl', 'Lidl', groceries),
      ('g2', 9, -112.75, 'Kaufland', 'Kaufland', groceries),
      ('g3', 16, -54.20 - i * 6, 'Billa', 'Billa', groceries),
      ('g4', 23, -97.10, 'Kaufland', 'Kaufland', groceries),
      ('f1', 7, -38.50, 'Restaurant', 'Happy', food),
      ('f2', 21, -22.80 - i * 5, 'Coffee', 'Costa Coffee', food),
      ('t1', 6, -62.00, 'Fuel', 'Shell', transport),
      ('t2', 20, -58.40 + i * 2, 'Fuel', 'OMV', transport),
      ('cinema', 25, -18.00 - i * 7, 'Cinema', 'Cinema City', fun)
    ) AS x(k, day, amt, descr, who, cat)
    WHERE d + x.day <= current_date OR (i = 0 AND x.k IN ('salary', 'rent', 'phone', 'g1', 'f1'));
    GET DIAGNOSTICS cnt = ROW_COUNT;
    n := n + cnt;
  END LOOP;
  -- Money moved to the savings account last month, not linked yet: the Accounts page suggests the transfer.
  d := (date_trunc('month', current_date) - interval '1 month')::date + 25;
  INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty)
  VALUES (a_cur, 'demo-move-out', d, -300, 'EUR', api.tpl('demo.toSavings'), NULL),
         (a_sav, 'demo-move-in', d + 1, 300, 'EUR', api.tpl('demo.toSavings'), NULL);
  n := n + 2;
  -- A credit card: purchases, what was owed 4 weeks ago and its top-up from the current account, already linked as a
  -- transfer.
  INSERT INTO accounts (connection_id, external_id, name, kind, currency)
  VALUES (c_bank, 'demo-card', api.tpl('demo.card'), 'credit_card', 'EUR') RETURNING id INTO a_card;
  INSERT INTO transactions (account_id, external_id, booked_at, amount, currency, description, counterparty, category_id, category_source) VALUES
    (a_card, 'demo-card-1', current_date - 26, -129.90, 'EUR', 'Amazon', 'Amazon', api.demo_category('Пазаруване'), 'rule'),
    (a_card, 'demo-card-2', current_date - 14, -38.20, 'EUR', 'Booking.com', 'Booking.com', api.demo_category('Пътувания'), 'rule'),
    (a_card, 'demo-card-pay', current_date - 9, 232.60, 'EUR', api.tpl('demo.cardTopUp'), NULL, NULL, NULL),
    (a_cur, 'demo-card-topup', current_date - 10, -232.60, 'EUR', api.tpl('demo.cardTopUp'), NULL, NULL, NULL);
  n := n + 4;
  -- The balances after the rows they include: whatever is typed in later moves them.
  PERFORM api.f_accounts__set_balance(jsonb_build_object('id', a_cur, 'amount', 3240.55)),
    api.f_accounts__set_balance(jsonb_build_object('id', a_sav, 'amount', 8500)),
    api.f_accounts__set_balance(jsonb_build_object('id', a_card, 'amount', -310.40, 'as_of', current_date - 28));
  PERFORM api.f_transfers__link(jsonb_build_object(
    'out_id', (SELECT id FROM transactions WHERE account_id = a_cur AND external_id = 'demo-card-topup'),
    'in_id', (SELECT id FROM transactions WHERE account_id = a_card AND external_id = 'demo-card-pay')));

  -- A broker with an ETF, two coins and gold (private ETF; shared coins and gold priced by the price job, with a
  -- rough provider price as the fallback until it runs: v_positions prefers the market price). The history below ends at
  -- these rough prices, so keep them near the market: far off, the chart jumps as soon as the real ones arrive.
  INSERT INTO connections (provider, external_id, name, institution, status, last_synced_at)
  VALUES ('import', 'demo-broker', api.tpl('demo.broker'), api.tpl('demo.broker'), 'active', now()) RETURNING id INTO c_broker;
  INSERT INTO accounts (connection_id, external_id, name, kind, currency)
  VALUES (c_broker, 'demo-invest', api.tpl('demo.broker'), 'broker', 'EUR') RETURNING id INTO a_inv;
  INSERT INTO balance_snapshots (account_id, as_of, amount, currency) VALUES (a_inv, current_date, 145.20, 'EUR');
  etf := api.resolve_asset(jsonb_build_object('asset', jsonb_build_object('symbol', 'VWCE', 'name', 'Vanguard FTSE All-World (demo)',
    'asset_class', 'etf', 'currency', 'EUR', 'price_source', 'provider')), false);
  btc := api.resolve_asset(jsonb_build_object('asset', jsonb_build_object('symbol', 'BTC', 'asset_class', 'crypto')), false);
  eth := api.resolve_asset(jsonb_build_object('asset', jsonb_build_object('symbol', 'ETH', 'asset_class', 'crypto')), false);
  SELECT id INTO gold FROM assets WHERE symbol = 'XAU' AND owner_user_id IS NULL ORDER BY id LIMIT 1;
  INSERT INTO holdings (account_id, asset_id, quantity, avg_cost, cost_currency, provider_price, provider_price_currency, provider_value, provider_value_currency, updated_at)
  VALUES (a_inv, etf, 48, 112.40, 'EUR', 131.60, 'EUR', 6316.80, 'EUR', now()),
         (a_inv, btc, 0.035, 52000, 'EUR', 46000, 'EUR', NULL, NULL, now()),
         (a_inv, eth, 0.6, 1300, 'EUR', 1470, 'EUR', NULL, NULL, now());
  IF gold IS NOT NULL THEN
    INSERT INTO holdings (account_id, asset_id, quantity, avg_cost, cost_currency, provider_price, provider_price_currency, updated_at)
    VALUES (a_inv, gold, 31.1, 68.50, 'EUR', 108.50, 'EUR', now());
  END IF;
  -- Only a demo ETF of this user's own gets the demo price: a shared VWCE (synced by someone's broker) keeps
  -- its real price (security audit run-2, lead #8).
  IF EXISTS (SELECT 1 FROM assets WHERE id = etf AND owner_user_id = api.uid()) THEN
    PERFORM api.store_price(etf, 131.60, 'EUR', NULL, 'demo');
  END IF;

  -- Plan, recurring investment, goal and budgets, through the normal functions (their ids are recorded)
  r := api.f_income__upsert(jsonb_build_object('name', api.tpl('demo.salary'), 'amount', 2800, 'frequency', 'monthly', 'day_of_month', 4));
  ids := ids || jsonb_build_object('income', jsonb_build_array(r->'item'->'id'));
  r := api.f_expenses__upsert(jsonb_build_object('name', api.tpl('demo.rent'), 'amount', 650, 'frequency', 'monthly', 'category_id', housing));
  ids := ids || jsonb_build_object('expenses', jsonb_build_array(r->'item'->'id'));
  r := api.f_recurring__upsert(jsonb_build_object('name', api.tpl('demo.recurring'), 'platform', api.tpl('demo.broker'), 'amount', 200, 'day_of_month', 10));
  ids := ids || jsonb_build_object('recurring', jsonb_build_array(r->'item'->'id'));
  r := api.f_goals__upsert(jsonb_build_object('name', api.tpl('demo.goal'), 'target_amount', 15000, 'metric', 'cash'));
  ids := ids || jsonb_build_object('goals', jsonb_build_array(r->'item'->'id'));
  -- Budgets for the everyday categories and the fixed bills, so the month's total isn't "used up" by rent on day one.
  FOR cat, old IN SELECT c.id, c.monthly_budget FROM categories c WHERE c.id IN (groceries, food, transport, housing, bills, phone, subs) LOOP
    budgets := budgets || jsonb_build_object(cat::text, old);
  END LOOP;
  UPDATE categories SET monthly_budget = CASE id WHEN groceries THEN 400 WHEN food THEN 120 WHEN transport THEN 150
    WHEN housing THEN 650 WHEN bills THEN 90 WHEN phone THEN 30 ELSE 30 END
  WHERE id IN (groceries, food, transport, housing, bills, phone, subs);
  limits := (SELECT jsonb_object_agg(id, monthly_budget) FROM categories WHERE id IN (groceries, food, transport, housing, bills, phone, subs));

  -- 1 g of gold a month (a quantity-based recurring investment) with its last three bought lots (Portfolio → Purchases)
  IF gold IS NOT NULL THEN
    r := api.f_recurring__upsert(jsonb_build_object('name', api.tpl('demo.gold'), 'platform', 'Tavex', 'asset_id', gold, 'quantity', 1, 'day_of_month', 5));
    ids := jsonb_set(ids, '{recurring}', (ids->'recurring') || jsonb_build_array(r->'item'->'id'));
    FOR i IN 0..2 LOOP
      d := (date_trunc('month', current_date) - make_interval(months => i))::date + 4;
      CONTINUE WHEN d > current_date;
      pid := api.record_purchase(gold, 'Tavex', 'DEMO-' || to_char(d, 'YYYYMM'), 1, d, 1, 112.80 + i * 1.7, 'EUR');
      IF pid IS NOT NULL THEN lots := lots || to_jsonb(pid); END IF;
    END LOOP;
  END IF;

  -- Car: fuel from the bank, other costs typed in, and date reminders (one due within the week)
  INSERT INTO vehicles (name, plate, make_model, year, monthly_budget, is_default)
  VALUES (api.tpl('demo.car'), 'CB 1234 KM', 'Škoda Octavia', 2019, 250, NOT EXISTS (SELECT 1 FROM vehicles WHERE is_default)) RETURNING id INTO car;
  INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, transaction_id)
  SELECT car, 'fuel', t.booked_at, -t.amount, t.id FROM transactions t WHERE t.account_id = a_cur AND t.external_id ~ '^demo-[0-9]+-t[12]$';
  INSERT INTO vehicle_costs (vehicle_id, kind, spent_at, amount, odometer) VALUES
    (car, 'insurance', current_date - 70, 384, NULL),
    (car, 'service', current_date - 34, 245.60, 87400),
    (car, 'tires', current_date - 21, 96, 88150),
    (car, 'wash', current_date - 9, 15, NULL),
    (car, 'parking', current_date - 3, 12.50, NULL);
  INSERT INTO vehicle_reminders (vehicle_id, kind, due_date, every_months, remind_days_before, amount) VALUES
    (car, 'inspection', current_date + 5, 12, 14, 45),
    (car, 'vignette', current_date + 38, 12, 14, 50),
    (car, 'insurance', current_date + 295, 12, 30, 384),
    (car, 'service', current_date + 150, 12, 14, NULL);

  -- Property: the rented flat (rent, electricity and internet from the bank) and a studio rented out (rent received)
  INSERT INTO properties (name, usage, address, monthly_budget, is_default)
  VALUES (api.tpl('demo.home'), 'rented', 'Sofia, Lozenets', 800, NOT EXISTS (SELECT 1 FROM properties WHERE is_default)) RETURNING id INTO home;
  INSERT INTO property_costs (property_id, kind, spent_at, amount, transaction_id)
  SELECT home, CASE WHEN t.external_id LIKE '%-rent' THEN 'rent' WHEN t.external_id LIKE '%-power' THEN 'electricity' ELSE 'internet' END,
    t.booked_at, -t.amount, t.id
  FROM transactions t WHERE t.account_id = a_cur AND t.external_id ~ '^demo-[0-9]+-(rent|power|phone)$';
  INSERT INTO properties (name, usage, address, monthly_budget) VALUES (api.tpl('demo.rental'), 'rental', 'Varna, Center', 60) RETURNING id INTO studio;
  INSERT INTO property_costs (property_id, kind, spent_at, amount)
  SELECT studio, x.kind, x.d, x.amt FROM (
    SELECT 'rent_income' AS kind, (date_trunc('month', current_date) - make_interval(months => g))::date
      + CASE WHEN g = 0 THEN least(1, extract(day FROM current_date)::int - 1) ELSE 1 END AS d, 420.00 AS amt FROM generate_series(0, 2) g
    UNION ALL SELECT 'fees', (date_trunc('month', current_date) - make_interval(months => g))::date + 14, 18.00 FROM generate_series(0, 2) g
    UNION ALL SELECT 'repair', current_date - 40, 135.00) x
  WHERE x.d <= current_date;
  INSERT INTO property_reminders (property_id, kind, due_date, every_months, remind_days_before, amount) VALUES
    (home, 'insurance', current_date + 12, 12, 14, 96),
    (studio, 'tax', current_date + 60, 12, 14, 140);

  -- Markets: a watchlist (shared coins and gold, priced by the price job) and two price alerts
  SELECT id INTO sol FROM assets WHERE symbol = 'SOL' AND owner_user_id IS NULL ORDER BY id LIMIT 1; -- only if it exists: the demo makes no shared assets
  FOR cat IN SELECT x FROM unnest(ARRAY[btc, eth, sol, gold]) x WHERE x IS NOT NULL LOOP
    IF NOT EXISTS (SELECT 1 FROM watchlist WHERE asset_id = cat) THEN
      INSERT INTO watchlist (asset_id) VALUES (cat);
      watched := watched || to_jsonb(cat);
    END IF;
  END LOOP;
  INSERT INTO alert_rules (kind, asset_id, threshold) VALUES ('price_above', btc, 60000) RETURNING to_jsonb(id) INTO r;
  alerts := alerts || r;
  INSERT INTO alert_rules (kind, asset_id, threshold) VALUES ('price_below', eth, 1500) RETURNING to_jsonb(id) INTO r;
  alerts := alerts || r;

  -- Subscriptions and bills, known from the start: this month's charge of some is still to come, and a new one needs three
  INSERT INTO detected_subscriptions (merchant_key, display_name, avg_amount, currency, charges, first_seen, last_seen, next_expected)
  SELECT api.merchant_key(t.counterparty, t.description), max(t.counterparty), round(avg(-t.amount), 2), 'EUR', count(*), min(t.booked_at),
    max(t.booked_at), max(t.booked_at) + 30
  FROM transactions t WHERE t.account_id = a_cur AND t.external_id ~ '^demo-[0-9]+-(netflix|spotify|phone|rent|power)$'
  GROUP BY 1
  ON CONFLICT (user_id, merchant_key) DO NOTHING;
  PERFORM api.refresh_subscriptions();
  -- Spotify went from 9.99 to 10.99 two charges ago (found by itself only after a fourth charge)
  UPDATE detected_subscriptions s SET prev_amount = 9.99, price_changed_at = (SELECT min(t.booked_at) FROM transactions t
    WHERE t.account_id = a_cur AND t.external_id ~ '^demo-[0-9]+-spotify$' AND t.amount = -10.99)
  WHERE s.display_name = 'Spotify';

  -- Net-worth history for the chart: 90 days of gentle growth up to yesterday, ending near today's real figure
  -- (only days without a snapshot). Cash grows ~9 €/day, investments ~13 €/day with a small wave.
  nw := api.net_worth_now();
  INSERT INTO net_worth_snapshots (as_of, total_eur, cash_eur, investments_eur, by_class, by_platform)
  SELECT current_date - g, round(c + v, 2), round(c, 2), round(v, 2), '{}', '{}'
  FROM generate_series(1, 90) g,
       LATERAL (SELECT (nw->>'cash_eur')::numeric - g * 9 AS c,
                       greatest((nw->>'investments_eur')::numeric - g * 13 + (250 * sin(g / 6.0))::numeric, 0) AS v) x
  ON CONFLICT (user_id, as_of) DO NOTHING;

  -- Monthly reports for the two previous months (stats as the report job gathers them, text by api.demo_report)
  FOR i IN 1..2 LOOP
    per := to_char(date_trunc('month', current_date) - make_interval(months => i), 'YYYY-MM');
    CONTINUE WHEN EXISTS (SELECT 1 FROM monthly_reports WHERE period = per);
    st := api.job_monthly_stats(per, api.uid());
    INSERT INTO monthly_reports (period, stats, content) VALUES (per, st, api.demo_report(st, true));
    PERFORM api.notify('report', api.tpl('report.title', jsonb_build_object('period', api.fmt_period(per))), api.tpl('report.body'),
      '/reports?period=' || per, 'report:' || per);
    periods := periods || to_jsonb(per);
  END LOOP;

  -- Alerts and reminders due now (the car inspection, the flat's insurance, budgets…) as notifications
  PERFORM api.alerts_now();

  ids := ids || jsonb_build_object('vehicles', jsonb_build_array(car), 'properties', jsonb_build_array(home, studio),
    'purchases', lots, 'watchlist', watched, 'alerts', alerts, 'reports', periods);
  INSERT INTO user_settings (key, value)
  VALUES ('demo_data', jsonb_build_object('loaded_at', now(), 'ids', ids, 'budgets', budgets, 'limits', limits, 'assets', jsonb_build_array(etf)))
  ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value;
  RETURN jsonb_build_object('ok', true, 'transactions', (SELECT count(*) FROM transactions WHERE account_id = a_cur));
END $$;

-- Removes what f_demo__load added and what the app worked out from it since (net worth, notifications, reports, which all
-- have demo money in them). The user's own entries made since then stay.
CREATE OR REPLACE FUNCTION api.f_demo__clear(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE d jsonb := api.setting('demo_data'); k text; v jsonb;
  since timestamptz := (d->>'loaded_at')::timestamptz - interval '1 minute';
BEGIN
  IF d IS NULL OR d = 'null'::jsonb THEN PERFORM api.fail('demo_not_loaded'); END IF;
  FOR v IN SELECT jsonb_array_elements(coalesce(d->'ids'->'purchases', '[]')) LOOP
    PERFORM api.remove_purchase((v #>> '{}')::bigint); -- takes the gold lots back off the holding
  END LOOP;
  DELETE FROM connections WHERE provider = 'import' AND external_id IN ('demo-bank', 'demo-broker'); -- accounts, transactions, holdings cascade
  DELETE FROM vehicles WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'vehicles', '[]')))::bigint);
  DELETE FROM properties WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'properties', '[]')))::bigint);
  DELETE FROM watchlist WHERE asset_id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'watchlist', '[]')))::bigint);
  DELETE FROM alert_rules WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'alerts', '[]')))::bigint);
  DELETE FROM monthly_reports WHERE created_at >= since OR period IN (SELECT jsonb_array_elements_text(coalesce(d->'ids'->'reports', '[]')));
  DELETE FROM detected_subscriptions WHERE merchant_key NOT IN (SELECT api.merchant_key(counterparty, description) FROM transactions WHERE amount < 0);
  PERFORM api.refresh_subscriptions();
  DELETE FROM notifications WHERE created_at >= since AND kind <> 'sync_error'; -- the demo has nothing to sync
  DELETE FROM income_sources WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'income', '[]')))::bigint);
  DELETE FROM planned_expenses WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'expenses', '[]')))::bigint);
  DELETE FROM recurring_investments WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'recurring', '[]')))::bigint);
  DELETE FROM goals WHERE id IN (SELECT (jsonb_array_elements_text(coalesce(d->'ids'->'goals', '[]')))::bigint);
  -- A limit goes back to what it was, unless the owner has set another one since (up to 0.1.2 the demo's weren't noted: by name)
  FOR k, v IN SELECT * FROM jsonb_each(coalesce(d->'budgets', '{}')) LOOP
    UPDATE categories SET monthly_budget = CASE WHEN jsonb_typeof(v) = 'number' THEN (v #>> '{}')::numeric END
    WHERE id = k::bigint AND monthly_budget = coalesce((d->'limits'->>k)::numeric, CASE name WHEN 'Храна и супермаркет' THEN 400
      WHEN 'Ресторанти и кафе' THEN 120 WHEN 'Транспорт и гориво' THEN 150 WHEN 'Жилище и наем' THEN 650 WHEN 'Сметки и комунални' THEN 90 ELSE 30 END);
  END LOOP;
  DELETE FROM net_worth_snapshots WHERE created_at >= since OR as_of >= since::date;
  DELETE FROM assets a WHERE a.owner_user_id = api.uid() AND a.id IN (SELECT (jsonb_array_elements_text(coalesce(d->'assets', '[]')))::bigint)
    AND NOT EXISTS (SELECT 1 FROM holdings h WHERE h.asset_id = a.id);
  DELETE FROM user_settings WHERE key = 'demo_data';
  RETURN jsonb_build_object('ok', true);
END $$;


-- ---------------------------------------------------------------------------
-- Support (phase 4, 06.11.2026): help articles, a read-only account status and "Send to the team".
-- ---------------------------------------------------------------------------

-- The help articles in every UI language (one row per article and language; English is the source and the
-- fallback). Edit db/help-articles.json, then npm run i18n:sql.
DROP FUNCTION IF EXISTS api.help_articles();
-- BEGIN GENERATED api.help_articles (scripts/gen-sql-messages.mjs from db/help-articles.json) --
CREATE OR REPLACE FUNCTION api.help_articles() RETURNS TABLE (slug text, lang text, title text, tags text, body text, ord int)
LANGUAGE sql IMMUTABLE AS $$
  SELECT a->>'slug', t.key, t.value->>'title', a->>'tags', t.value->>'body', o::int
  FROM jsonb_array_elements($help$[{"slug":"getting-started","tags":"basics,start,dashboard,overview,first steps","text":{"en":{"title":"Getting started","body":"KontoMate shows all your money in one place: bank accounts and cards, investments, crypto, gold and cash. It runs on your computer, keeps your data in a folder there and only reads: it can never trade, pay or move money. The welcome guide on the Dashboard walks you through the first steps, and \"Try with demo data\" lets you look around first. Add money by connecting a bank or platform with your own read-only keys (Connections), by importing a statement or positions (Import), or by typing in an account or cash with its balance (Accounts), or gold and shares (Portfolio). Then set a monthly budget (Budget) and a goal (Goals). With an AI key (Settings → AI) the Assistant answers questions about your own numbers."},"bg":{"title":"Първи стъпки","body":"KontoMate показва всичките ви пари на едно място: банкови сметки и карти, инвестиции, крипто, злато и пари в брой. Работи на вашия компютър, пази данните в папка там и само чете: никога не може да търгува, плаща или мести пари. Ръководството на таблото ви води през първите стъпки, а „Пробвай с демо данни“ ви позволява първо да разгледате. Добавяте пари, като свържете банка или платформа с ваши ключове само за четене (Връзки), като импортирате извлечение или позиции (Импорт) или като въведете сметка или пари в брой с баланса (Сметки), или злато и акции (Портфейл). После задайте месечен бюджет (Бюджет) и цел (Цели). С AI ключ (Настройки → AI) асистентът отговаря на въпроси за собствените ви числа."},"de":{"title":"Erste Schritte","body":"KontoMate zeigt dein ganzes Geld an einem Ort: Bankkonten und Karten, Anlagen, Krypto, Gold und Bargeld. Es läuft auf deinem Computer, speichert deine Daten dort in einem Ordner und liest nur: Es kann nie handeln, zahlen oder Geld bewegen. Der Willkommensguide im Dashboard führt durch die ersten Schritte, und „Mit Demodaten ausprobieren“ lässt dich erst schauen. Geld fügst du hinzu, indem du eine Bank oder Plattform mit eigenen Nur-Lese-Schlüsseln verbindest (Verbindungen), einen Auszug oder Positionen importierst (Import) oder ein Konto oder Bargeld mit dem Stand (Konten) oder Gold und Aktien (Portfolio) eintippst. Dann setze ein Monatsbudget (Budget) und ein Ziel (Ziele). Mit einem KI-Schlüssel (Einstellungen → KI) beantwortet der Assistent Fragen zu deinen Zahlen."},"es":{"title":"Primeros pasos","body":"KontoMate muestra todo tu dinero en un solo lugar: cuentas y tarjetas, inversiones, cripto, oro y efectivo. Funciona en tu ordenador, guarda tus datos en una carpeta allí y solo lee: nunca puede operar, pagar ni mover dinero. La guía de bienvenida del panel te lleva por los primeros pasos, y «Probar con datos de demostración» te deja mirar primero. Añade dinero conectando un banco o plataforma con tus claves de solo lectura (Conexiones), importando un extracto o posiciones (Importar) o escribiendo una cuenta o el efectivo con su saldo (Cuentas), u oro y acciones (Cartera). Luego fija un presupuesto mensual (Presupuesto) y un objetivo (Objetivos). Con una clave de IA (Ajustes → IA) el asistente responde sobre tus propias cifras."},"fr":{"title":"Premiers pas","body":"KontoMate montre tout votre argent au même endroit : comptes et cartes, placements, crypto, or et espèces. Il tourne sur votre ordinateur, garde vos données dans un dossier sur place et ne fait que lire : il ne peut jamais négocier, payer ni déplacer d’argent. Le guide de bienvenue du tableau de bord vous accompagne, et « Essayer avec des données de démo » permet de regarder d’abord. Ajoutez votre argent en connectant une banque ou une plateforme avec vos clés en lecture seule (Connexions), en important un relevé ou des positions (Import) ou en saisissant un compte ou des espèces avec leur solde (Comptes), ou de l’or et des actions (Portefeuille). Fixez ensuite un budget mensuel (Budget) et un objectif (Objectifs). Avec une clé d’IA (Paramètres → IA), l’assistant répond sur vos propres chiffres."},"it":{"title":"Primi passi","body":"KontoMate mostra tutto il tuo denaro in un unico posto: conti e carte, investimenti, cripto, oro e contanti. Gira sul tuo computer, tiene i dati in una cartella lì e legge soltanto: non può mai fare trading, pagare o spostare denaro. La guida di benvenuto nella dashboard ti accompagna nei primi passi, e «Prova con dati demo» ti fa dare prima un’occhiata. Aggiungi denaro collegando una banca o piattaforma con le tue chiavi in sola lettura (Connessioni), importando un estratto o le posizioni (Importa) o inserendo un conto o i contanti con il saldo (Conti), oppure oro e azioni (Portafoglio). Poi imposta un budget mensile (Budget) e un obiettivo (Obiettivi). Con una chiave IA (Impostazioni → IA) l’assistente risponde sui tuoi numeri."},"pl":{"title":"Pierwsze kroki","body":"KontoMate pokazuje wszystkie twoje pieniądze w jednym miejscu: konta i karty, inwestycje, krypto, złoto i gotówkę. Działa na twoim komputerze, trzyma dane w folderze na nim i tylko czyta: nigdy nie może handlować, płacić ani przenosić pieniędzy. Przewodnik na pulpicie prowadzi przez pierwsze kroki, a „Wypróbuj na danych demo” pozwala najpierw się rozejrzeć. Dodaj pieniądze, łącząc bank lub platformę własnymi kluczami tylko do odczytu (Połączenia), importując wyciąg lub pozycje (Import) albo wpisując konto lub gotówkę z saldem (Konta), a także złoto i akcje (Portfel). Potem ustaw miesięczny budżet (Budżet) i cel (Cele). Z kluczem AI (Ustawienia → AI) asystent odpowiada na pytania o twoje liczby."},"ro":{"title":"Primii pași","body":"KontoMate arată toți banii tăi într-un singur loc: conturi și carduri, investiții, cripto, aur și numerar. Rulează pe computerul tău, ține datele într-un folder acolo și doar citește: nu poate niciodată tranzacționa, plăti sau muta bani. Ghidul de bun venit din panou te duce prin primii pași, iar „Încearcă cu date demo” te lasă să te uiți întâi. Adaugă bani conectând o bancă sau o platformă cu cheile tale doar pentru citire (Conexiuni), importând un extras sau poziții (Import) ori introducând un cont sau numerar cu soldul (Conturi), sau aur și acțiuni (Portofoliu). Apoi setează un buget lunar (Buget) și un obiectiv (Obiective). Cu o cheie AI (Setări → AI), asistentul răspunde despre propriile cifre."}}},{"slug":"bank-connections","tags":"bank,add bank,connect,enable banking,statement,account,psd2,revolut,postbank,callback,can't be reached","text":{"en":{"title":"Adding a bank","body":"Two ways. Connect: on Connections, set up your own free Enable Banking application once (the page lists the steps; register https://127.0.0.1:47615/bank-callback as its redirect URL and link your accounts there), then press \"Connect a bank\". You approve read-only access in your bank; afterwards the browser shows \"This site can't be reached\". That is expected: copy the whole address from the address bar and paste it into KontoMate. Access lasts up to 180 days, then press Reconnect. Connected banks sync every few hours while KontoMate runs, and with Sync. Import: on Import choose \"Bank statement\", pick the account and add a statement (PDF, CSV, Excel, XML or a photo). KontoMate never asks for your bank password; you log in at your bank."},"bg":{"title":"Добавяне на банка","body":"Два начина. Свързване: в Връзки веднъж настройте ваше безплатно приложение в Enable Banking (страницата показва стъпките; регистрирайте https://127.0.0.1:47615/bank-callback като redirect URL и свържете сметките си там), после натиснете „Свържи банка“. Одобрявате достъп само за четене в банката; после браузърът показва „Сайтът не може да бъде достигнат“. Това е очаквано: копирайте целия адрес от адресната лента и го поставете в KontoMate. Достъпът важи до 180 дни, после натиснете Свържи отново. Свързаните банки се синхронизират на няколко часа, докато KontoMate работи, и със Синхронизирай. Импорт: в Импорт изберете „Банково извлечение“, изберете сметката и добавете извлечение (PDF, CSV, Excel, XML или снимка). KontoMate никога не иска паролата ви за банката; влизате в самата банка."},"de":{"title":"Eine Bank hinzufügen","body":"Zwei Wege. Verbinden: Richte unter Verbindungen einmal deine eigene kostenlose Enable-Banking-Anwendung ein (die Seite zeigt die Schritte; trage https://127.0.0.1:47615/bank-callback als Redirect-URL ein und verknüpfe dort deine Konten), dann tippe auf „Bank verbinden“. Du erlaubst in deiner Bank den Lesezugriff; danach zeigt der Browser „Website nicht erreichbar“. Das ist so gewollt: Kopiere die ganze Adresse aus der Adressleiste und füge sie in KontoMate ein. Der Zugriff gilt bis zu 180 Tage, dann tippe auf Neu verbinden. Verbundene Banken synchronisieren alle paar Stunden, solange KontoMate läuft, und mit Synchronisieren. Import: Wähle unter Import „Kontoauszug“, das Konto und füge einen Auszug hinzu (PDF, CSV, Excel, XML oder Foto). KontoMate fragt nie nach deinem Bankpasswort; du meldest dich bei deiner Bank an."},"es":{"title":"Añadir un banco","body":"Dos formas. Conectar: en Conexiones configura una vez tu propia aplicación gratuita de Enable Banking (la página muestra los pasos; registra https://127.0.0.1:47615/bank-callback como URL de redirección y vincula allí tus cuentas), y pulsa «Conectar un banco». Apruebas el acceso de solo lectura en tu banco; después el navegador muestra «No se puede acceder a este sitio». Es lo esperado: copia la dirección completa de la barra y pégala en KontoMate. El acceso dura hasta 180 días; luego pulsa Volver a conectar. Los bancos conectados se sincronizan cada pocas horas mientras KontoMate está abierto, y con Sincronizar. Importar: en Importar elige «Extracto bancario», la cuenta y añade un extracto (PDF, CSV, Excel, XML o foto). KontoMate nunca pide la contraseña del banco; entras en tu propio banco."},"fr":{"title":"Ajouter une banque","body":"Deux façons. Connecter : dans Connexions, configurez une fois votre propre application Enable Banking gratuite (la page indique les étapes ; enregistrez https://127.0.0.1:47615/bank-callback comme URL de redirection et liez-y vos comptes), puis appuyez sur « Connecter une banque ». Vous autorisez l’accès en lecture seule dans votre banque ; ensuite le navigateur affiche « Ce site est inaccessible ». C’est normal : copiez l’adresse complète depuis la barre d’adresse et collez-la dans KontoMate. L’accès dure jusqu’à 180 jours, puis appuyez sur Reconnecter. Les banques connectées se synchronisent toutes les quelques heures tant que KontoMate tourne, et avec Synchroniser. Importer : dans Import, choisissez « Relevé bancaire », le compte, et ajoutez un relevé (PDF, CSV, Excel, XML ou photo). KontoMate ne demande jamais votre mot de passe bancaire ; vous vous connectez chez votre banque."},"it":{"title":"Aggiungere una banca","body":"Due modi. Collegare: in Connessioni configura una volta la tua applicazione Enable Banking gratuita (la pagina mostra i passi; registra https://127.0.0.1:47615/bank-callback come URL di reindirizzamento e collega lì i tuoi conti), poi premi «Collega una banca». Approvi l’accesso in sola lettura nella tua banca; dopo, il browser mostra «Impossibile raggiungere il sito». È previsto: copia l’indirizzo completo dalla barra e incollalo in KontoMate. L’accesso dura fino a 180 giorni, poi premi Ricollega. Le banche collegate si sincronizzano ogni poche ore mentre KontoMate è aperto, e con Sincronizza. Importare: in Importa scegli «Estratto conto», il conto e aggiungi un estratto (PDF, CSV, Excel, XML o foto). KontoMate non chiede mai la password della banca; accedi alla tua banca."},"pl":{"title":"Dodawanie banku","body":"Dwa sposoby. Połączenie: w Połączeniach raz skonfiguruj własną bezpłatną aplikację Enable Banking (strona pokazuje kroki; zarejestruj https://127.0.0.1:47615/bank-callback jako adres przekierowania i połącz tam konta), potem naciśnij „Połącz bank”. Zatwierdzasz w banku dostęp tylko do odczytu; potem przeglądarka pokaże „Nie można uzyskać dostępu do tej witryny”. Tak ma być: skopiuj cały adres z paska i wklej go w KontoMate. Dostęp trwa do 180 dni, potem naciśnij Połącz ponownie. Połączone banki synchronizują się co kilka godzin, gdy KontoMate działa, i przyciskiem Synchronizuj. Import: w Imporcie wybierz „Wyciąg bankowy”, konto i dodaj wyciąg (PDF, CSV, Excel, XML lub zdjęcie). KontoMate nigdy nie pyta o hasło do banku; logujesz się w swoim banku."},"ro":{"title":"Adăugarea unei bănci","body":"Două moduri. Conectare: în Conexiuni configurează o dată propria aplicație gratuită Enable Banking (pagina arată pașii; înregistrează https://127.0.0.1:47615/bank-callback ca URL de redirecționare și leagă acolo conturile), apoi apasă „Conectează o bancă”. Aprobi în bancă accesul doar pentru citire; după aceea browserul arată „Site-ul nu poate fi accesat”. E normal: copiază adresa completă din bara de adrese și lipește-o în KontoMate. Accesul ține până la 180 de zile, apoi apasă Reconectează. Băncile conectate se sincronizează la câteva ore cât KontoMate rulează, și cu Sincronizează. Import: în Import alege „Extras de cont”, contul și adaugă un extras (PDF, CSV, Excel, XML sau o fotografie). KontoMate nu îți cere niciodată parola băncii; te autentifici la banca ta."}}},{"slug":"account-missing-or-split","tags":"missing account,split,twice,duplicate,merge,hidden,accounts","text":{"en":{"title":"An account is missing or shows up twice","body":"Missing: import a statement of that account on Import and choose \"+ New account…\" with the bank, your own name for the account, its type and currency. Or press \"Add account\" on Accounts & transactions and type in its name and balance. Twice: an older import may have used another name for the same account; use \"Merge into…\" on Import or Accounts, and transactions that are in both are kept once. To start an account again from zero, use \"Undo import\" on its files or \"Delete\" on the account."},"bg":{"title":"Сметка липсва или се показва два пъти","body":"Липсва: импортирайте извлечение на тази сметка в Импорт и изберете „+ Нова сметка…“ с банката, ваше име за сметката, вида и валутата. Или натиснете „Добави сметка“ в Сметки и транзакции и въведете името и баланса ѝ. Два пъти: по-стар импорт може да е използвал друго име за същата сметка; използвайте „Обедини с…“ в Импорт или Сметки, а транзакциите, които са и в двете, остават веднъж. За да започнете сметка отначало, използвайте „Отмени импорта“ за файловете ѝ или „Изтрий“ за сметката."},"de":{"title":"Ein Konto fehlt oder erscheint doppelt","body":"Fehlt: Importiere unter Import einen Auszug dieses Kontos und wähle „+ Neues Konto…“ mit Bank, eigenem Namen, Art und Währung. Oder drücke unter Konten & Umsätze „Konto hinzufügen“ und gib Namen und Kontostand ein. Doppelt: Ein älterer Import hat vielleicht einen anderen Namen für dasselbe Konto verwendet; nutze „Zusammenführen mit…“ unter Import oder Konten, Buchungen, die in beiden sind, bleiben einmal. Um ein Konto neu zu beginnen, nutze „Import rückgängig“ bei seinen Dateien oder „Löschen“ beim Konto."},"es":{"title":"Falta una cuenta o aparece dos veces","body":"Falta: importa un extracto de esa cuenta en Importar y elige «+ Cuenta nueva…» con el banco, tu propio nombre para la cuenta, el tipo y la moneda. O pulsa «Añadir cuenta» en Cuentas y movimientos y escribe su nombre y su saldo. Dos veces: una importación anterior pudo usar otro nombre para la misma cuenta; usa «Unir con…» en Importar o Cuentas, y los movimientos que están en ambas quedan una sola vez. Para empezar una cuenta de cero, usa «Deshacer importación» en sus archivos o «Eliminar» en la cuenta."},"fr":{"title":"Un compte manque ou apparaît deux fois","body":"Il manque : importez un relevé de ce compte dans Import et choisissez « + Nouveau compte… » avec la banque, votre nom pour le compte, le type et la devise. Ou cliquez sur « Ajouter un compte » dans Comptes et opérations et saisissez son nom et son solde. Deux fois : un ancien import a pu utiliser un autre nom pour le même compte ; utilisez « Fusionner avec… » dans Import ou Comptes, et les opérations présentes dans les deux ne restent qu’une fois. Pour repartir de zéro sur un compte, utilisez « Annuler l’import » sur ses fichiers ou « Supprimer » sur le compte."},"it":{"title":"Un conto manca o compare due volte","body":"Manca: importa un estratto di quel conto in Importa e scegli «+ Nuovo conto…» con la banca, un tuo nome per il conto, il tipo e la valuta. Oppure premi «Aggiungi conto» in Conti e movimenti e scrivi il nome e il saldo. Due volte: un’importazione precedente può aver usato un altro nome per lo stesso conto; usa «Unisci a…» in Importa o Conti, e i movimenti presenti in entrambi restano una volta sola. Per ricominciare un conto da zero, usa «Annulla importazione» sui suoi file o «Elimina» sul conto."},"pl":{"title":"Brakuje konta albo pojawia się dwa razy","body":"Brakuje: zaimportuj w Imporcie wyciąg tego konta i wybierz „+ Nowe konto…” z bankiem, własną nazwą konta, rodzajem i walutą. Albo naciśnij „Dodaj konto” na stronie Konta i transakcje i wpisz nazwę oraz saldo. Dwa razy: starszy import mógł użyć innej nazwy dla tego samego konta; użyj „Połącz z…” w Imporcie lub Kontach, a transakcje obecne w obu zostaną raz. Aby zacząć konto od zera, użyj „Cofnij import” przy jego plikach albo „Usuń” przy koncie."},"ro":{"title":"Un cont lipsește sau apare de două ori","body":"Lipsește: importă un extras al acelui cont în Import și alege „+ Cont nou…” cu banca, un nume al tău pentru cont, tipul și moneda. Sau apasă „Adaugă cont” în Conturi și tranzacții și scrie numele și soldul. De două ori: un import mai vechi poate a folosit alt nume pentru același cont; folosește „Unește cu…” în Import sau Conturi, iar tranzacțiile din ambele rămân o singură dată. Ca să începi un cont de la zero, folosește „Anulează importul” la fișierele lui sau „Șterge” la cont."}}},{"slug":"import-problems","tags":"error,failed,can't read,cannot read,file,import,rows,wrong,missing,duplicate,already imported,too long,yearly,year,pages,timeout,big file,ai key","text":{"en":{"title":"When a file can't be read","body":"Reading a file needs an AI key, or a model on your computer (Settings → AI). If no rows are found, the file may be a poor scan, password-protected or a summary without rows: download it again as PDF or CSV, or take a sharp screenshot. \"Already imported\" means the same file was saved before; use Undo import under Imported files to import it again. One file holds about a month: at most 10 PDF pages or 300 CSV rows. Download yearly statements month by month. If the AI answers with an error, check its key and credit in Settings → AI."},"bg":{"title":"Когато файл не може да се прочете","body":"Четенето на файл изисква AI ключ или модел на вашия компютър (Настройки → AI). Ако не се намерят редове, файлът може да е лошо сканиран, защитен с парола или обобщение без редове: изтеглете го отново като PDF или CSV или направете ясна снимка на екрана. „Вече е импортиран“ значи, че същият файл е запазен преди; използвайте Отмени импорта в Импортирани файлове, за да го импортирате отново. Един файл е около месец: до 10 страници PDF или 300 реда CSV. Годишните извлечения изтегляйте месец по месец. Ако AI отговори с грешка, проверете ключа и кредита му в Настройки → AI."},"de":{"title":"Wenn eine Datei nicht gelesen werden kann","body":"Eine Datei zu lesen braucht einen KI-Schlüssel oder ein Modell auf deinem Computer (Einstellungen → KI). Werden keine Zeilen gefunden, ist die Datei vielleicht schlecht gescannt, passwortgeschützt oder eine Übersicht ohne Zeilen: Lade sie neu als PDF oder CSV herunter oder mach einen scharfen Screenshot. „Bereits importiert“ heißt, dieselbe Datei wurde schon gespeichert; nutze „Import rückgängig“ unter Importierte Dateien, um sie erneut zu importieren. Eine Datei umfasst etwa einen Monat: höchstens 10 PDF-Seiten oder 300 CSV-Zeilen. Jahresauszüge Monat für Monat herunterladen. Antwortet die KI mit einem Fehler, prüfe Schlüssel und Guthaben in Einstellungen → KI."},"es":{"title":"Cuando un archivo no se puede leer","body":"Leer un archivo requiere una clave de IA o un modelo en tu ordenador (Ajustes → IA). Si no se encuentran filas, el archivo puede ser un escaneo malo, estar protegido con contraseña o ser un resumen sin filas: descárgalo de nuevo como PDF o CSV, o haz una captura nítida. «Ya importado» significa que el mismo archivo se guardó antes; usa Deshacer importación en Archivos importados para volver a importarlo. Un archivo abarca un mes aprox.: como mucho 10 páginas PDF o 300 filas CSV. Descarga los extractos anuales mes a mes. Si la IA responde con un error, revisa su clave y saldo en Ajustes → IA."},"fr":{"title":"Quand un fichier ne peut pas être lu","body":"Lire un fichier demande une clé d’IA ou un modèle sur votre ordinateur (Paramètres → IA). Si aucune ligne n’est trouvée, le fichier est peut-être mal scanné, protégé par mot de passe ou un résumé sans lignes : retéléchargez-le en PDF ou CSV, ou faites une capture nette. « Déjà importé » signifie que le même fichier a déjà été enregistré ; utilisez Annuler l’import dans Fichiers importés pour le réimporter. Un fichier couvre environ un mois : au plus 10 pages PDF ou 300 lignes CSV. Téléchargez les relevés annuels mois par mois. Si l’IA répond par une erreur, vérifiez sa clé et son crédit dans Paramètres → IA."},"it":{"title":"Quando un file non si riesce a leggere","body":"Leggere un file richiede una chiave IA o un modello sul tuo computer (Impostazioni → IA). Se non si trovano righe, il file può essere una scansione scadente, protetto da password o un riepilogo senza righe: scaricalo di nuovo come PDF o CSV, o fai uno screenshot nitido. «Già importato» significa che lo stesso file è stato salvato prima; usa Annulla importazione in File importati per importarlo di nuovo. Un file copre circa un mese: al massimo 10 pagine PDF o 300 righe CSV. Scarica gli estratti annuali mese per mese. Se l’IA risponde con un errore, controlla chiave e credito in Impostazioni → IA."},"pl":{"title":"Gdy pliku nie da się odczytać","body":"Odczyt pliku wymaga klucza AI albo modelu na twoim komputerze (Ustawienia → AI). Jeśli nie znaleziono wierszy, plik może być słabym skanem, chroniony hasłem lub być podsumowaniem bez wierszy: pobierz go ponownie jako PDF lub CSV albo zrób wyraźny zrzut ekranu. „Już zaimportowano” oznacza, że ten sam plik zapisano wcześniej; użyj Cofnij import w Zaimportowanych plikach, by zaimportować go ponownie. Jeden plik to mniej więcej miesiąc: najwyżej 10 stron PDF lub 300 wierszy CSV. Wyciągi roczne pobieraj miesiąc po miesiącu. Jeśli AI odpowie błędem, sprawdź klucz i środki w Ustawienia → AI."},"ro":{"title":"Când un fișier nu poate fi citit","body":"Citirea unui fișier necesită o cheie AI sau un model pe computerul tău (Setări → AI). Dacă nu se găsesc rânduri, fișierul poate fi o scanare slabă, protejat cu parolă sau un rezumat fără rânduri: descarcă-l din nou ca PDF sau CSV ori fă o captură clară. „Deja importat” înseamnă că același fișier a fost salvat înainte; folosește Anulează importul în Fișiere importate ca să-l imporți din nou. Un fișier acoperă cam o lună: cel mult 10 pagini PDF sau 300 de rânduri CSV. Descarcă extrasele anuale lună de lună. Dacă AI răspunde cu o eroare, verifică cheia și creditul în Setări → AI."}}},{"slug":"import-statements","tags":"import,statement,pdf,csv,photo,screenshot,receipt,invoice,tavex,revolut,excel,xlsx,xml,undo,merge,balance","text":{"en":{"title":"Importing statements, receipts and invoices","body":"Import reads a PDF, CSV, Excel, XML, photo or screenshot and shows the rows for you to check; nothing is saved until you confirm. Choose what the file holds: transactions (a bank statement), positions (holdings) or purchases (Tavex orders, invoices; several files at once). For a statement, pick its account or \"+ New account…\". Statements of one account add up month by month, and rows already there are greyed out, so overlaps are safe. You can type the closing balance so the account shows it. \"Undo import\" removes exactly what a file added. Each file counts toward your daily AI limit (Settings → AI)."},"bg":{"title":"Импорт на извлечения, касови бележки и фактури","body":"Импортът чете PDF, CSV, Excel, XML, снимка или екранна снимка и показва редовете за проверка; нищо не се запазва, докато не потвърдите. Изберете какво съдържа файлът: транзакции (банково извлечение), позиции или покупки (поръчки от Tavex, фактури; няколко файла наведнъж). За извлечение изберете сметката му или „+ Нова сметка…“. Извлеченията на една сметка се натрупват месец по месец, а редовете, които вече ги има, са посивени, така че застъпването е безопасно. Можете да въведете крайното салдо, за да се показва. „Отмени импорта“ премахва точно това, което файлът е добавил. Всеки файл се брои към дневния AI лимит (Настройки → AI)."},"de":{"title":"Auszüge, Belege und Rechnungen importieren","body":"Import liest ein PDF, CSV, Excel, XML, Foto oder einen Screenshot und zeigt dir die Zeilen zur Prüfung; nichts wird gespeichert, bevor du bestätigst. Wähle, was die Datei enthält: Transaktionen (Kontoauszug), Positionen oder Käufe (Tavex-Bestellungen, Rechnungen; mehrere Dateien auf einmal). Für einen Auszug wähle sein Konto oder „+ Neues Konto…“. Auszüge eines Kontos summieren sich Monat für Monat, vorhandene Zeilen sind ausgegraut, Überschneidungen also sicher. Du kannst den Endsaldo eintragen, damit das Konto ihn zeigt. „Import rückgängig“ entfernt genau, was eine Datei hinzugefügt hat. Jede Datei zählt zu deinem täglichen KI-Limit (Einstellungen → KI)."},"es":{"title":"Importar extractos, recibos y facturas","body":"Importar lee un PDF, CSV, Excel, XML, foto o captura y te muestra las filas para revisarlas; no se guarda nada hasta que confirmes. Elige qué contiene el archivo: transacciones (extracto bancario), posiciones o compras (pedidos de Tavex, facturas; varios archivos a la vez). Para un extracto, elige su cuenta o «+ Cuenta nueva…». Los extractos de una cuenta se suman mes a mes, y las filas que ya existen aparecen en gris, así que solaparlos es seguro. Puedes escribir el saldo final para que la cuenta lo muestre. «Deshacer importación» quita exactamente lo que añadió un archivo. Cada archivo cuenta para tu límite diario de IA (Ajustes → IA)."},"fr":{"title":"Importer des relevés, tickets et factures","body":"Import lit un PDF, CSV, Excel, XML, une photo ou une capture et vous montre les lignes à vérifier ; rien n’est enregistré avant votre confirmation. Choisissez ce que contient le fichier : transactions (relevé bancaire), positions ou achats (commandes Tavex, factures ; plusieurs fichiers à la fois). Pour un relevé, choisissez son compte ou « + Nouveau compte… ». Les relevés d’un compte s’additionnent mois par mois, et les lignes déjà présentes sont grisées : les chevauchements sont sans risque. Vous pouvez saisir le solde final pour que le compte l’affiche. « Annuler l’import » retire exactement ce qu’un fichier a ajouté. Chaque fichier compte dans votre limite quotidienne d’IA (Paramètres → IA)."},"it":{"title":"Importare estratti, scontrini e fatture","body":"Importa legge un PDF, CSV, Excel, XML, foto o screenshot e ti mostra le righe da controllare; nulla viene salvato finché non confermi. Scegli cosa contiene il file: transazioni (estratto bancario), posizioni o acquisti (ordini Tavex, fatture; più file insieme). Per un estratto scegli il suo conto o «+ Nuovo conto…». Gli estratti di un conto si sommano mese per mese, e le righe già presenti sono in grigio, quindi le sovrapposizioni sono sicure. Puoi inserire il saldo finale perché il conto lo mostri. «Annulla importazione» toglie esattamente ciò che un file ha aggiunto. Ogni file conta nel tuo limite giornaliero di IA (Impostazioni → IA)."},"pl":{"title":"Import wyciągów, paragonów i faktur","body":"Import czyta PDF, CSV, Excel, XML, zdjęcie lub zrzut ekranu i pokazuje wiersze do sprawdzenia; nic nie jest zapisywane, dopóki nie potwierdzisz. Wybierz, co zawiera plik: transakcje (wyciąg bankowy), pozycje lub zakupy (zamówienia Tavex, faktury; kilka plików naraz). Dla wyciągu wybierz jego konto lub „+ Nowe konto…”. Wyciągi jednego konta sumują się miesiąc po miesiącu, a wiersze, które już są, są wyszarzone, więc nakładanie się jest bezpieczne. Możesz wpisać saldo końcowe, by konto je pokazywało. „Cofnij import” usuwa dokładnie to, co dodał plik. Każdy plik liczy się do dziennego limitu AI (Ustawienia → AI)."},"ro":{"title":"Importul extraselor, bonurilor și facturilor","body":"Importul citește un PDF, CSV, Excel, XML, o fotografie sau o captură și îți arată rândurile de verificat; nimic nu se salvează până nu confirmi. Alege ce conține fișierul: tranzacții (extras bancar), poziții sau achiziții (comenzi Tavex, facturi; mai multe fișiere deodată). Pentru un extras, alege contul lui sau „+ Cont nou…”. Extrasele unui cont se adună lună de lună, iar rândurile care există deja sunt gri, deci suprapunerile sunt sigure. Poți introduce soldul final ca să-l arate contul. „Anulează importul” elimină exact ce a adăugat un fișier. Fiecare fișier contează la limita zilnică de AI (Setări → AI)."}}},{"slug":"platforms","tags":"binance,trading 212,ibkr,interactive brokers,kraken,coinbase,bybit,etoro,revolut,platform,positions,exchange,broker,api key,read-only","text":{"en":{"title":"Adding an exchange or broker","body":"Connect: on Connections, press \"Connect\" beside the platform (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): the window lists the steps for a read-only key and takes it. KontoMate reads the platform first and refuses a key that can trade or withdraw. Trading 212 and eToro don't show a key's rights, so there it's up to you to choose read only. Positions then update every few hours while KontoMate runs, and with Sync. The key stays on this computer. Import: for other platforms (e.g. Revolut), choose Positions on Import and add a statement, an export or a screenshot; each import replaces that platform's positions."},"bg":{"title":"Добавяне на борса или брокер","body":"Свързване: във Връзки натиснете „Свържи“ до платформата (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): прозорецът показва стъпките за ключ само за четене и приема ключа. KontoMate първо чете платформата и отказва ключ, който може да търгува или тегли. Trading 212 и eToro не показват правата на ключа, затова там вие трябва да изберете само четене. После позициите се обновяват на няколко часа, докато KontoMate работи, и със Синхронизирай. Ключът остава на този компютър. Импорт: за други платформи (напр. Revolut) изберете Позиции в Импорт и добавете извлечение, експорт или снимка; всеки импорт заменя позициите на тази платформа."},"de":{"title":"Börse oder Broker hinzufügen","body":"Verbinden: Klicke unter Verbindungen neben der Plattform (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro) auf „Verbinden“: Das Fenster nennt die Schritte für einen Nur-Lese-Schlüssel und nimmt ihn an. KontoMate liest die Plattform zuerst und lehnt Schlüssel ab, die handeln oder abheben können. Trading 212 und eToro zeigen die Rechte eines Schlüssels nicht, dort musst du also selbst nur Leserechte wählen. Danach aktualisieren sich die Positionen alle paar Stunden, solange KontoMate läuft, und mit Synchronisieren. Der Schlüssel bleibt auf diesem Computer. Import: Für andere Plattformen (z. B. Revolut) wähle unter Import „Positionen“ und füge einen Auszug, Export oder Screenshot hinzu; jeder Import ersetzt die Positionen dieser Plattform."},"es":{"title":"Añadir un exchange o bróker","body":"Conectar: en Conexiones pulsa «Conectar» junto a la plataforma (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): la ventana muestra los pasos para crear una clave de solo lectura y la recibe. KontoMate lee primero la plataforma y rechaza una clave que pueda operar o retirar. Trading 212 y eToro no muestran los permisos de una clave, así que allí te toca a ti elegir solo lectura. Después las posiciones se actualizan cada pocas horas mientras KontoMate está abierto, y con Sincronizar. La clave se queda en este ordenador. Importar: para otras plataformas (p. ej. Revolut), elige Posiciones en Importar y añade un extracto, una exportación o una captura; cada importación sustituye las posiciones de esa plataforma."},"fr":{"title":"Ajouter une plateforme ou un courtier","body":"Connecter : dans Connexions, cliquez sur « Connecter » à côté de la plateforme (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro) : la fenêtre donne les étapes pour créer une clé en lecture seule et la reçoit. KontoMate lit d’abord la plateforme et refuse une clé qui peut négocier ou retirer. Trading 212 et eToro n’indiquent pas les droits d’une clé : c’est donc à vous d’y choisir la lecture seule. Les positions se mettent ensuite à jour toutes les quelques heures tant que KontoMate tourne, et avec Synchroniser. La clé reste sur cet ordinateur. Importer : pour d’autres plateformes (p. ex. Revolut), choisissez Positions dans Import et ajoutez un relevé, un export ou une capture ; chaque import remplace les positions de cette plateforme."},"it":{"title":"Aggiungere un exchange o broker","body":"Collegare: in Connessioni premi «Collega» accanto alla piattaforma (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): la finestra elenca i passi per una chiave in sola lettura e la riceve. KontoMate legge prima la piattaforma e rifiuta una chiave che può fare trading o prelevare. Trading 212 ed eToro non mostrano i permessi di una chiave, quindi lì tocca a te scegliere la sola lettura. Poi le posizioni si aggiornano ogni poche ore mentre KontoMate è aperto, e con Sincronizza. La chiave resta su questo computer. Importare: per altre piattaforme (es. Revolut) scegli Posizioni in Importa e aggiungi un estratto, un export o uno screenshot; ogni importazione sostituisce le posizioni di quella piattaforma."},"pl":{"title":"Dodawanie giełdy lub brokera","body":"Połączenie: w Połączeniach naciśnij „Połącz” obok platformy (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): okno podaje kroki do utworzenia klucza tylko do odczytu i go przyjmuje. KontoMate najpierw czyta platformę i odrzuca klucz, który może handlować lub wypłacać. Trading 212 i eToro nie pokazują uprawnień klucza, więc tam sam musisz wybrać tylko odczyt. Potem pozycje aktualizują się co kilka godzin, gdy KontoMate działa, i przyciskiem Synchronizuj. Klucz zostaje na tym komputerze. Import: dla innych platform (np. Revolut) wybierz Pozycje w Imporcie i dodaj wyciąg, eksport lub zrzut ekranu; każdy import zastępuje pozycje tej platformy."},"ro":{"title":"Adăugarea unui exchange sau broker","body":"Conectare: în Conexiuni apasă „Conectează” lângă platformă (Binance, Trading 212, Interactive Brokers, Kraken, Coinbase, Bybit, eToro): fereastra arată pașii pentru o cheie doar pentru citire și o primește. KontoMate citește întâi platforma și refuză o cheie care poate tranzacționa sau retrage. Trading 212 și eToro nu arată drepturile unei chei, așa că acolo tu trebuie să alegi doar citire. Apoi pozițiile se actualizează la câteva ore cât KontoMate rulează, și cu Sincronizează. Cheia rămâne pe acest computer. Import: pentru alte platforme (de ex. Revolut), alege Poziții în Import și adaugă un extras, un export sau o captură; fiecare import înlocuiește pozițiile acelei platforme."}}},{"slug":"prices","tags":"price,value,update,coingecko,gold,stocks,etf,wrong value,eur,no price","text":{"en":{"title":"Prices and values","body":"Everything is shown in euros. Bulgaria has used the euro since 01.01.2026: amounts in leva, from an old statement or from your bank, are turned into euros at the fixed rate (1 euro = 1.95583 leva). Crypto, gold and silver prices update every 15 minutes from CoinGecko while KontoMate runs. Stocks and ETFs are valued at the price a connected platform reports, at the one in your last positions import, or at the one you enter yourself. A coin CoinGecko doesn't know shows no price. Gold and silver are counted in grams."},"bg":{"title":"Цени и стойности","body":"Всичко се показва в евро. България използва еврото от 01.01.2026: сумите в левове от старо извлечение или от банката се преизчисляват в евро по фиксирания курс (1 евро = 1,95583 лева). Цените на крипто, злато и сребро се обновяват на всеки 15 минути от CoinGecko, докато KontoMate работи. Акциите и ETF се оценяват по цената, която подава свързана платформа, по цената от последния импорт на позиции или по цената, която въведете сами. Монета, която CoinGecko не познава, е без цена. Златото и среброто се броят в грамове."},"de":{"title":"Preise und Werte","body":"Alles wird in Euro angezeigt. Bulgarien hat seit dem 01.01.2026 den Euro: Beträge in Lew aus einem alten Auszug oder von deiner Bank rechnet KontoMate zum festen Kurs in Euro um (1 Euro = 1,95583 Lew). Krypto-, Gold- und Silberpreise kommen alle 15 Minuten von CoinGecko, solange KontoMate läuft. Aktien und ETFs werden zum Preis bewertet, den eine verbundene Plattform meldet, zum Preis im letzten Positionsimport oder zu dem, den du selbst eingibst. Eine Coin, die CoinGecko nicht kennt, hat keinen Preis. Gold und Silber zählen in Gramm."},"es":{"title":"Precios y valores","body":"Todo se muestra en euros. Bulgaria usa el euro desde el 01.01.2026: los importes en levas de un extracto antiguo o de tu banco se convierten a euros al tipo fijo (1 euro = 1,95583 levas). Los precios de cripto, oro y plata se actualizan cada 15 minutos desde CoinGecko mientras KontoMate está abierto. Acciones y ETF se valoran al precio que da una plataforma conectada, al de tu última importación de posiciones o al que introduzcas tú. Una moneda que CoinGecko no conoce no tiene precio. El oro y la plata se cuentan en gramos."},"fr":{"title":"Prix et valeurs","body":"Tout est affiché en euros. La Bulgarie utilise l’euro depuis le 01.01.2026 : les montants en levs d’un ancien relevé ou de votre banque sont convertis en euros au taux fixe (1 euro = 1,95583 lev). Les prix des cryptos, de l’or et de l’argent se mettent à jour toutes les 15 minutes via CoinGecko tant que KontoMate tourne. Actions et ETF sont valorisés au prix donné par une plateforme connectée, à celui de votre dernier import de positions ou à celui que vous saisissez. Une crypto inconnue de CoinGecko n’a pas de prix. L’or et l’argent se comptent en grammes."},"it":{"title":"Prezzi e valori","body":"Tutto è mostrato in euro. La Bulgaria usa l’euro dal 01.01.2026: gli importi in lev di un vecchio estratto conto o della tua banca vengono convertiti in euro al cambio fisso (1 euro = 1,95583 lev). I prezzi di cripto, oro e argento si aggiornano ogni 15 minuti da CoinGecko mentre KontoMate è aperto. Azioni ed ETF sono valutati al prezzo dato da una piattaforma collegata, a quello dell’ultima importazione delle posizioni o a quello che inserisci tu. Una moneta che CoinGecko non conosce non ha prezzo. Oro e argento si contano in grammi."},"pl":{"title":"Ceny i wartości","body":"Wszystko jest pokazane w euro. Bułgaria używa euro od 01.01.2026: kwoty w lewach ze starego wyciągu lub z banku są przeliczane na euro po stałym kursie (1 euro = 1,95583 lewa). Ceny krypto, złota i srebra aktualizują się co 15 minut z CoinGecko, gdy KontoMate działa. Akcje i ETF są wyceniane po cenie podanej przez połączoną platformę, z ostatniego importu pozycji lub wpisanej przez ciebie. Moneta nieznana CoinGecko nie ma ceny. Złoto i srebro liczone są w gramach."},"ro":{"title":"Prețuri și valori","body":"Totul este afișat în euro. Bulgaria folosește euro din 01.01.2026: sumele în leva dintr-un extras vechi sau de la banca ta se convertesc în euro la cursul fix (1 euro = 1,95583 leva). Prețurile cripto, aurului și argintului se actualizează la 15 minute de la CoinGecko cât KontoMate rulează. Acțiunile și ETF-urile sunt evaluate la prețul dat de o platformă conectată, la cel din ultimul import de poziții sau la cel pe care îl scrii tu. O monedă pe care CoinGecko n-o cunoaște nu are preț. Aurul și argintul se numără în grame."}}},{"slug":"budget-categories","tags":"budget,category,limit,uncategorized,rules,categorise,transfer,calendar,sorting","text":{"en":{"title":"Budget and categories","body":"New transactions get categories after an import or sync: your own rules first, then AI if you added a key (anything left is done within the hour). Change a category on Accounts & transactions; you can save it as a rule for that payee. Money moved between your own accounts can be linked as a transfer, so it doesn't count as spending. Set monthly limits per category on Budget; its calendar shows spending day by day, and an alert tells you when a limit is reached. Rules are unlimited; AI sorting counts toward your daily AI limit."},"bg":{"title":"Бюджет и категории","body":"Новите транзакции получават категории след импорт или синхронизиране: първо вашите правила, после AI, ако сте добавили ключ (останалото се прави до час). Сменяйте категория в Сметки и транзакции; можете да я запазите като правило за този получател. Пари между ваши сметки могат да се свържат като превод, за да не се броят за разход. Задайте месечни лимити по категории в Бюджет; календарът му показва разходите ден по ден, а известие ви казва, когато лимит е достигнат. Правилата са без ограничение; сортирането с AI се брои към дневния AI лимит."},"de":{"title":"Budget und Kategorien","body":"Neue Buchungen bekommen nach Import oder Synchronisierung Kategorien: zuerst deine eigenen Regeln, dann KI, wenn du einen Schlüssel hinzugefügt hast (der Rest innerhalb einer Stunde). Ändere eine Kategorie unter Konten & Buchungen; du kannst sie als Regel für diesen Empfänger speichern. Geld zwischen eigenen Konten lässt sich als Überweisung verknüpfen und zählt dann nicht als Ausgabe. Setze unter Budget Monatslimits je Kategorie; der Kalender zeigt Ausgaben Tag für Tag, und ein Alarm meldet ein erreichtes Limit. Regeln sind unbegrenzt; KI-Sortierung zählt zum täglichen KI-Limit."},"es":{"title":"Presupuesto y categorías","body":"Las transacciones nuevas reciben categoría tras importar o sincronizar: primero tus reglas, luego la IA si añadiste una clave (lo que quede se hace en una hora). Cambia una categoría en Cuentas y transacciones; puedes guardarla como regla para ese beneficiario. El dinero entre tus propias cuentas se puede vincular como transferencia y así no cuenta como gasto. Fija límites mensuales por categoría en Presupuesto; su calendario muestra el gasto día a día, y una alerta avisa al alcanzar un límite. Las reglas son ilimitadas; el orden por IA cuenta para tu límite diario de IA."},"fr":{"title":"Budget et catégories","body":"Les nouvelles transactions reçoivent une catégorie après un import ou une synchronisation : vos règles d’abord, puis l’IA si vous avez ajouté une clé (le reste dans l’heure). Changez une catégorie dans Comptes et transactions ; vous pouvez l’enregistrer comme règle pour ce bénéficiaire. L’argent entre vos propres comptes peut être lié comme virement et ne compte alors pas comme dépense. Fixez des limites mensuelles par catégorie dans Budget ; son calendrier montre les dépenses jour par jour, et une alerte prévient quand une limite est atteinte. Les règles sont illimitées ; le tri par IA compte dans votre limite quotidienne d’IA."},"it":{"title":"Budget e categorie","body":"Le nuove transazioni ricevono una categoria dopo un’importazione o sincronizzazione: prima le tue regole, poi l’IA se hai aggiunto una chiave (il resto entro un’ora). Cambia una categoria in Conti e transazioni; puoi salvarla come regola per quel beneficiario. Il denaro tra i tuoi conti può essere collegato come trasferimento e così non conta come spesa. Imposta limiti mensili per categoria in Budget; il suo calendario mostra la spesa giorno per giorno, e un avviso segnala un limite raggiunto. Le regole sono illimitate; l’ordinamento con IA conta nel limite giornaliero di IA."},"pl":{"title":"Budżet i kategorie","body":"Nowe transakcje dostają kategorie po imporcie lub synchronizacji: najpierw twoje reguły, potem AI, jeśli dodałeś klucz (reszta w ciągu godziny). Zmień kategorię w Kontach i transakcjach; możesz zapisać ją jako regułę dla tego odbiorcy. Pieniądze między twoimi kontami można połączyć jako przelew, żeby nie liczyły się jako wydatek. Ustaw miesięczne limity kategorii w Budżecie; jego kalendarz pokazuje wydatki dzień po dniu, a alert informuje o osiągniętym limicie. Reguły są bez limitu; sortowanie przez AI liczy się do dziennego limitu AI."},"ro":{"title":"Buget și categorii","body":"Tranzacțiile noi primesc categorii după import sau sincronizare: întâi regulile tale, apoi AI dacă ai adăugat o cheie (restul în decurs de o oră). Schimbă o categorie în Conturi și tranzacții; o poți salva ca regulă pentru acel beneficiar. Banii mutați între propriile conturi pot fi legați ca transfer, ca să nu conteze drept cheltuială. Setează limite lunare pe categorii în Buget; calendarul arată cheltuielile zi de zi, iar o alertă te anunță când o limită e atinsă. Regulile sunt nelimitate; sortarea cu AI contează la limita zilnică de AI."}}},{"slug":"subscriptions-bills","tags":"subscription,subscriptions,bill,bills,netflix,spotify,recurring payment,price change,missed,more expensive","text":{"en":{"title":"Subscriptions and bills","body":"KontoMate finds subscriptions and regular bills in your imported transactions (at least three similar charges in different months). Subscriptions shows each one with its latest amount and next expected date, and what is due in the coming weeks. When a bill gets more expensive, or doesn't come within 5 days of its expected date, you get an alert."},"bg":{"title":"Абонаменти и сметки","body":"KontoMate открива абонаменти и редовни сметки в импортираните ви транзакции (поне три подобни плащания в различни месеци). Абонаменти показва всеки с последната сума и следващата очаквана дата, както и какво предстои през следващите седмици. Когато сметка поскъпне или не дойде до 5 дни след очакваната дата, получавате известие."},"de":{"title":"Abos und Rechnungen","body":"KontoMate findet Abos und regelmäßige Rechnungen in deinen importierten Umsätzen (mindestens drei ähnliche Abbuchungen in verschiedenen Monaten). Abos zeigt jedes mit dem letzten Betrag und dem nächsten erwarteten Datum sowie, was in den kommenden Wochen fällig ist. Wird eine Rechnung teurer oder kommt sie nicht innerhalb von 5 Tagen nach dem erwarteten Datum, bekommst du eine Benachrichtigung."},"es":{"title":"Suscripciones y facturas","body":"KontoMate encuentra suscripciones y facturas habituales en tus transacciones importadas (al menos tres cargos parecidos en meses distintos). Suscripciones muestra cada una con su último importe y la próxima fecha prevista, y lo que vence en las próximas semanas. Cuando una factura sube de precio o no llega en los 5 días siguientes a la fecha prevista, recibes una alerta."},"fr":{"title":"Abonnements et factures","body":"KontoMate repère les abonnements et factures régulières dans vos transactions importées (au moins trois prélèvements similaires sur des mois différents). Abonnements montre chacun avec son dernier montant et sa prochaine date prévue, ainsi que ce qui arrive dans les semaines à venir. Quand une facture augmente, ou n’arrive pas dans les 5 jours suivant la date prévue, vous recevez une alerte."},"it":{"title":"Abbonamenti e bollette","body":"KontoMate trova abbonamenti e bollette ricorrenti nelle transazioni importate (almeno tre addebiti simili in mesi diversi). Abbonamenti mostra ciascuno con l’ultimo importo e la prossima data prevista, e cosa scade nelle prossime settimane. Quando una bolletta rincara o non arriva entro 5 giorni dalla data prevista, ricevi un avviso."},"pl":{"title":"Subskrypcje i rachunki","body":"KontoMate znajduje subskrypcje i stałe rachunki w zaimportowanych transakcjach (co najmniej trzy podobne obciążenia w różnych miesiącach). Subskrypcje pokazują każdą z ostatnią kwotą i kolejną oczekiwaną datą oraz to, co przypada w najbliższych tygodniach. Gdy rachunek podrożeje albo nie przyjdzie w ciągu 5 dni od oczekiwanej daty, dostajesz alert."},"ro":{"title":"Abonamente și facturi","body":"KontoMate găsește abonamentele și facturile regulate în tranzacțiile importate (cel puțin trei plăți asemănătoare în luni diferite). Abonamente arată fiecare cu ultima sumă și următoarea dată așteptată, plus ce urmează în săptămânile următoare. Când o factură se scumpește sau nu vine în 5 zile de la data așteptată, primești o alertă."}}},{"slug":"transfers","tags":"transfer,transfers,own accounts,savings,credit card,top-up,double,counted twice,moved money","text":{"en":{"title":"Transfers between your accounts","body":"When money leaves one of your accounts and the same amount arrives in another within a few days, Accounts suggests linking them as a transfer. A linked transfer counts as neither income nor spending, so budgets and reports stay right. Top-ups of a credit card from your current account are matched the same way. You can dismiss a suggestion or unlink a transfer later."},"bg":{"title":"Преводи между ваши сметки","body":"Когато пари излязат от една ваша сметка и същата сума постъпи в друга до няколко дни, Сметки предлага да ги свържете като превод. Свързаният превод не се брои нито за приход, нито за разход, така че бюджетите и отчетите остават точни. Захранванията на кредитна карта от разплащателната сметка се свързват по същия начин. Можете да отхвърлите предложение или по-късно да разкачите превод."},"de":{"title":"Umbuchungen zwischen deinen Konten","body":"Wenn Geld ein Konto verlässt und derselbe Betrag innerhalb weniger Tage auf einem anderen ankommt, schlägt Konten vor, beides als Umbuchung zu verknüpfen. Eine verknüpfte Umbuchung zählt weder als Einnahme noch als Ausgabe, so bleiben Budgets und Berichte richtig. Aufladungen einer Kreditkarte vom Girokonto werden genauso erkannt. Du kannst einen Vorschlag verwerfen oder eine Umbuchung später wieder lösen."},"es":{"title":"Transferencias entre tus cuentas","body":"Cuando sale dinero de una de tus cuentas y el mismo importe llega a otra en pocos días, Cuentas sugiere enlazarlos como transferencia. Una transferencia enlazada no cuenta como ingreso ni como gasto, así que presupuestos e informes siguen correctos. Las recargas de una tarjeta de crédito desde la cuenta corriente se emparejan igual. Puedes descartar una sugerencia o desenlazar una transferencia después."},"fr":{"title":"Virements entre vos comptes","body":"Quand de l’argent quitte un de vos comptes et que le même montant arrive sur un autre en quelques jours, Comptes propose de les lier comme virement. Un virement lié ne compte ni comme revenu ni comme dépense : budgets et rapports restent justes. Les recharges d’une carte de crédit depuis le compte courant sont rapprochées de la même façon. Vous pouvez écarter une suggestion ou délier un virement plus tard."},"it":{"title":"Trasferimenti tra i tuoi conti","body":"Quando del denaro esce da un tuo conto e lo stesso importo arriva su un altro entro pochi giorni, Conti propone di collegarli come trasferimento. Un trasferimento collegato non conta né come entrata né come spesa, così budget e report restano corretti. Le ricariche di una carta di credito dal conto corrente vengono abbinate allo stesso modo. Puoi scartare un suggerimento o scollegare un trasferimento in seguito."},"pl":{"title":"Przelewy między twoimi kontami","body":"Gdy pieniądze wychodzą z jednego twojego konta, a ta sama kwota w ciągu kilku dni wpływa na inne, Konta proponują połączenie ich jako przelewu. Połączony przelew nie liczy się ani jako przychód, ani jako wydatek, więc budżety i raporty są poprawne. Spłaty karty kredytowej z konta osobistego są dopasowywane tak samo. Możesz odrzucić propozycję lub później rozłączyć przelew."},"ro":{"title":"Transferuri între conturile tale","body":"Când bani ies dintr-un cont al tău și aceeași sumă intră în altul în câteva zile, Conturi propune să le legi ca transfer. Un transfer legat nu contează nici ca venit, nici ca cheltuială, deci bugetele și rapoartele rămân corecte. Alimentările unui card de credit din contul curent sunt potrivite la fel. Poți respinge o propunere sau dezlega un transfer mai târziu."}}},{"slug":"recurring-goals","tags":"recurring,dca,investment,mark as done,goal,target","text":{"en":{"title":"Recurring investments and goals","body":"Recurring investments remind you of a fixed amount or quantity each month (e.g. €200 in an ETF or 1 g of gold) and track whether you made it; Mark as done records the month. Importing a purchase document ticks the month off with the real price. Goals track net worth, investments, cash or a manual amount toward a target and estimate when you'll reach it."},"bg":{"title":"Регулярни инвестиции и цели","body":"Регулярните инвестиции ви напомнят за фиксирана сума или количество всеки месец (напр. 200 € в ETF или 1 г злато) и следят дали сте я направили; „Отбележи като направена“ записва месеца. Импортът на документ за покупка отбелязва месеца с реалната цена. Целите следят нетната стойност, инвестициите, кеша или ръчна сума спрямо целта и изчисляват кога ще я достигнете."},"de":{"title":"Sparpläne und Ziele","body":"Sparpläne erinnern dich jeden Monat an einen festen Betrag oder eine feste Menge (z. B. 200 € in einen ETF oder 1 g Gold) und verfolgen, ob du ihn umgesetzt hast; „Als erledigt markieren“ hält den Monat fest. Der Import eines Kaufbelegs hakt den Monat mit dem echten Preis ab. Ziele verfolgen Nettovermögen, Investments, Bargeld oder einen manuellen Betrag bis zu einem Zielwert und schätzen, wann du ihn erreichst."},"es":{"title":"Inversiones periódicas y objetivos","body":"Las inversiones periódicas te recuerdan cada mes un importe o una cantidad fijos (p. ej. 200 € en un ETF o 1 g de oro) y registran si lo hiciste; «Marcar como hecha» registra el mes. Importar un documento de compra marca el mes con el precio real. Los objetivos siguen el patrimonio neto, las inversiones, el efectivo o un importe manual hacia una meta y estiman cuándo la alcanzarás."},"fr":{"title":"Investissements réguliers et objectifs","body":"Les investissements réguliers vous rappellent chaque mois un montant ou une quantité fixe (p. ex. 200 € dans un ETF ou 1 g d'or) et suivent si vous l'avez fait ; « Marquer comme fait » enregistre le mois. Importer un justificatif d'achat coche le mois au prix réel. Les objectifs suivent le patrimoine net, les investissements, les liquidités ou un montant manuel vers une cible et estiment quand vous l'atteindrez."},"it":{"title":"Investimenti periodici e obiettivi","body":"Gli investimenti periodici ti ricordano ogni mese un importo o una quantità fissi (ad es. 200 € in un ETF o 1 g di oro) e tengono traccia se l'hai fatto; «Segna come fatto» registra il mese. Importare un documento d'acquisto spunta il mese con il prezzo reale. Gli obiettivi seguono patrimonio netto, investimenti, liquidità o un importo manuale verso un traguardo e stimano quando lo raggiungerai."},"pl":{"title":"Inwestycje regularne i cele","body":"Inwestycje regularne co miesiąc przypominają o stałej kwocie lub ilości (np. 200 € w ETF lub 1 g złota) i śledzą, czy ją zrealizowałeś; „Oznacz jako zrobioną” zapisuje miesiąc. Import dokumentu zakupu odhacza miesiąc z rzeczywistą ceną. Cele śledzą wartość netto, inwestycje, gotówkę lub kwotę wpisaną ręcznie względem celu i szacują, kiedy go osiągniesz."},"ro":{"title":"Investiții periodice și obiective","body":"Investițiile periodice îți amintesc în fiecare lună de o sumă sau o cantitate fixă (de ex. 200 € într-un ETF sau 1 g de aur) și urmăresc dacă ai făcut-o; „Marchează ca făcută” înregistrează luna. Importul unui document de achiziție bifează luna cu prețul real. Obiectivele urmăresc averea netă, investițiile, numerarul sau o sumă introdusă manual față de o țintă și estimează când o vei atinge."}}},{"slug":"assistant","tags":"assistant,chat,ai,confirm,proposal,photo,key","text":{"en":{"title":"The AI assistant","body":"The Assistant answers questions about your own data with the AI key you added (Settings → AI) and can read photos of receipts. It never changes anything by itself: when it suggests adding a transaction, an alert or marking an investment done, you press Confirm under the chat. It states facts and trends but gives no personal advice to buy or sell. Messages count toward your daily AI limit, which you can raise or lift for the day."},"bg":{"title":"AI асистентът","body":"Асистентът отговаря на въпроси за вашите данни с AI ключа, който сте добавили (Настройки → AI), и може да чете снимки на касови бележки. Никога не променя нищо сам: когато предложи да добави транзакция, известие или да отбележи инвестиция, вие натискате Потвърди под чата. Казва факти и тенденции, но не дава лични съвети да купувате или продавате. Съобщенията се броят към дневния AI лимит, който можете да вдигнете или да махнете за деня."},"de":{"title":"Der KI-Assistent","body":"Der Assistent beantwortet Fragen zu deinen Daten mit dem KI-Schlüssel, den du hinzugefügt hast (Einstellungen → KI), und kann Fotos von Belegen lesen. Er ändert nie etwas von selbst: Schlägt er vor, eine Buchung, einen Alarm hinzuzufügen oder eine Anlage als erledigt zu markieren, tippst du unter dem Chat auf Bestätigen. Er nennt Fakten und Trends, gibt aber keine persönlichen Kauf- oder Verkaufsempfehlungen. Nachrichten zählen zum täglichen KI-Limit, das du erhöhen oder für heute aufheben kannst."},"es":{"title":"El asistente de IA","body":"El asistente responde sobre tus propios datos con la clave de IA que añadiste (Ajustes → IA) y puede leer fotos de recibos. Nunca cambia nada por su cuenta: cuando propone añadir una transacción, una alerta o marcar una inversión como hecha, pulsas Confirmar bajo el chat. Da hechos y tendencias, pero no consejos personales de compra o venta. Los mensajes cuentan para tu límite diario de IA, que puedes subir o levantar por hoy."},"fr":{"title":"L’assistant IA","body":"L’assistant répond aux questions sur vos données avec la clé d’IA que vous avez ajoutée (Paramètres → IA) et sait lire des photos de tickets. Il ne change jamais rien de lui-même : quand il propose d’ajouter une transaction, une alerte ou de marquer un investissement comme fait, vous appuyez sur Confirmer sous le chat. Il donne des faits et des tendances, mais aucun conseil personnel d’achat ou de vente. Les messages comptent dans votre limite quotidienne d’IA, que vous pouvez relever ou lever pour la journée."},"it":{"title":"L’assistente IA","body":"L’assistente risponde a domande sui tuoi dati con la chiave IA che hai aggiunto (Impostazioni → IA) e sa leggere foto di scontrini. Non cambia mai nulla da solo: quando propone di aggiungere una transazione, un avviso o segnare un investimento come fatto, premi Conferma sotto la chat. Dà fatti e tendenze, ma nessun consiglio personale di comprare o vendere. I messaggi contano nel limite giornaliero di IA, che puoi alzare o togliere per la giornata."},"pl":{"title":"Asystent AI","body":"Asystent odpowiada na pytania o twoje dane kluczem AI, który dodałeś (Ustawienia → AI), i umie czytać zdjęcia paragonów. Nigdy nic nie zmienia sam: gdy zaproponuje dodanie transakcji, alertu lub oznaczenie inwestycji, naciskasz Potwierdź pod czatem. Podaje fakty i trendy, ale nie daje osobistych porad kupna ani sprzedaży. Wiadomości liczą się do dziennego limitu AI, który możesz podnieść lub znieść na dziś."},"ro":{"title":"Asistentul AI","body":"Asistentul răspunde la întrebări despre datele tale cu cheia AI adăugată (Setări → AI) și poate citi fotografii ale bonurilor. Nu schimbă nimic singur: când propune să adauge o tranzacție, o alertă sau să marcheze o investiție, apeși Confirmă sub chat. Spune fapte și tendințe, dar nu dă sfaturi personale de cumpărare sau vânzare. Mesajele contează la limita zilnică de AI, pe care o poți mări sau ridica pentru azi."}}},{"slug":"alerts-notifications","tags":"alert,notification,reminder,price alert,monthly report,desktop notification,insights,tips","text":{"en":{"title":"Alerts and reminders","body":"Alerts and reminders show on the Alerts page: a price above or below a level, a budget exceeded, a large expense, a low balance, a bill that didn't come or got more expensive, a month without a statement, and short insights such as spending faster than usual (Settings → Notifications). While the desktop app runs in the background, they also appear as system notifications. In the first days of a month KontoMate writes a report on the month before, with AI if you added a key. Nothing is e-mailed: KontoMate has no server to send from."},"bg":{"title":"Известия и напомняния","body":"Известията и напомнянията са в страницата Известия: цена над или под ниво, надвишен бюджет, голям разход, ниско салдо, сметка, която не е дошла или е поскъпнала, месец без извлечение, и кратки наблюдения, напр. харчене по-бързо от обичайното (Настройки → Известия). Докато приложението работи във фонов режим, те се показват и като системни известия. В първите дни на месеца KontoMate пише отчет за предишния месец, с AI, ако сте добавили ключ. Нищо не се изпраща по имейл: KontoMate няма сървър, от който да изпраща."},"de":{"title":"Alarme und Erinnerungen","body":"Alarme und Erinnerungen erscheinen auf der Seite Alarme: ein Preis über oder unter einer Marke, ein überschrittenes Budget, eine große Ausgabe, ein niedriger Kontostand, eine Rechnung, die ausblieb oder teurer wurde, ein Monat ohne Auszug, und kurze Hinweise wie schnelleres Ausgeben als sonst (Einstellungen → Benachrichtigungen). Läuft die Desktop-App im Hintergrund, kommen sie auch als Systembenachrichtigung. In den ersten Tagen eines Monats schreibt KontoMate einen Bericht über den Vormonat, mit KI, wenn du einen Schlüssel hinzugefügt hast. Nichts wird gemailt: KontoMate hat keinen Server zum Senden."},"es":{"title":"Alertas y recordatorios","body":"Las alertas y recordatorios aparecen en la página Alertas: un precio por encima o por debajo de un nivel, un presupuesto superado, un gasto grande, un saldo bajo, una factura que no llegó o subió, un mes sin extracto, y avisos breves como gastar más rápido de lo habitual (Ajustes → Notificaciones). Mientras la app de escritorio está en segundo plano, también salen como notificaciones del sistema. En los primeros días del mes, KontoMate escribe un informe del mes anterior, con IA si añadiste una clave. No se envía nada por e-mail: KontoMate no tiene servidor desde el que enviar."},"fr":{"title":"Alertes et rappels","body":"Alertes et rappels s’affichent sur la page Alertes : un prix au-dessus ou en dessous d’un seuil, un budget dépassé, une grosse dépense, un solde bas, une facture absente ou plus chère, un mois sans relevé, et de courts constats comme des dépenses plus rapides que d’habitude (Paramètres → Notifications). Quand l’app de bureau tourne en arrière-plan, ils apparaissent aussi en notifications système. Dans les premiers jours du mois, KontoMate rédige un rapport sur le mois précédent, avec l’IA si vous avez ajouté une clé. Rien n’est envoyé par e-mail : KontoMate n’a pas de serveur pour envoyer."},"it":{"title":"Avvisi e promemoria","body":"Avvisi e promemoria compaiono nella pagina Avvisi: un prezzo sopra o sotto una soglia, un budget superato, una spesa grande, un saldo basso, una bolletta non arrivata o più cara, un mese senza estratto, e brevi osservazioni come spendere più in fretta del solito (Impostazioni → Notifiche). Mentre l’app desktop gira in background, appaiono anche come notifiche di sistema. Nei primi giorni del mese KontoMate scrive un report sul mese precedente, con l’IA se hai aggiunto una chiave. Nulla viene inviato per e-mail: KontoMate non ha un server da cui inviare."},"pl":{"title":"Alerty i przypomnienia","body":"Alerty i przypomnienia są na stronie Alerty: cena powyżej lub poniżej progu, przekroczony budżet, duży wydatek, niskie saldo, rachunek, który nie przyszedł lub podrożał, miesiąc bez wyciągu, i krótkie spostrzeżenia, np. szybsze wydawanie niż zwykle (Ustawienia → Powiadomienia). Gdy aplikacja działa w tle, pokazują się też jako powiadomienia systemowe. W pierwszych dniach miesiąca KontoMate pisze raport o poprzednim miesiącu, z pomocą AI, jeśli dodasz klucz. Nic nie jest wysyłane e-mailem: KontoMate nie ma serwera, z którego mógłby wysyłać."},"ro":{"title":"Alerte și mementouri","body":"Alertele și mementourile apar pe pagina Alerte: un preț peste sau sub un prag, buget depășit, o cheltuială mare, sold scăzut, o factură care n-a venit sau s-a scumpit, o lună fără extras și scurte observații, de exemplu cheltuieli mai rapide decât de obicei (Setări → Notificări). Cât aplicația rulează în fundal, apar și ca notificări de sistem. În primele zile ale lunii, KontoMate scrie un raport despre luna trecută, cu AI dacă ai adăugat o cheie. Nimic nu se trimite pe e-mail: KontoMate nu are server de pe care să trimită."}}},{"slug":"security","tags":"security,lock,password,app lock,keys,keychain,forgot","text":{"en":{"title":"App lock and keys","body":"KontoMate has no account and no login. If others use this computer, turn on the app lock (Settings → App lock): a password and a time after which KontoMate locks itself. There is no way to recover a forgotten lock password; then close KontoMate and delete lock.json in the data folder: the app opens without a lock. The lock doesn't encrypt your files. Bank, platform and AI keys are stored in files encrypted by your system's key store (Windows DPAPI, macOS Keychain, Linux Secret Service); where there is none they are not encrypted, and KontoMate says so. They are never in the database, backups or exports."},"bg":{"title":"Заключване и ключове","body":"KontoMate няма акаунт и вход. Ако и други ползват този компютър, включете заключването (Настройки → Заключване на приложението): парола и време, след което KontoMate се заключва. Забравена парола не може да се възстанови; тогава затворете KontoMate и изтрийте lock.json в папката с данни: приложението се отваря без заключване. Заключването не криптира файловете ви. Ключовете за банки, платформи и AI се пазят във файлове, криптирани от хранилището на системата ви (Windows DPAPI, macOS Keychain, Linux Secret Service); където няма такова, не са криптирани и KontoMate ви казва. Никога не са в базата, резервните копия или експортите."},"de":{"title":"App-Sperre und Schlüssel","body":"KontoMate hat kein Konto und keine Anmeldung. Nutzen andere diesen Computer, schalte die App-Sperre ein (Einstellungen → App-Sperre): ein Passwort und eine Zeit, nach der sich KontoMate sperrt. Ein vergessenes Sperr-Passwort lässt sich nicht wiederherstellen; schließe dann KontoMate und lösche lock.json im Datenordner: Die App öffnet sich ohne Sperre. Die Sperre verschlüsselt deine Dateien nicht. Bank-, Plattform- und KI-Schlüssel liegen in Dateien, die der Schlüsselspeicher deines Systems verschlüsselt (Windows DPAPI, macOS-Schlüsselbund, Linux Secret Service); gibt es keinen, sind sie nicht verschlüsselt, und KontoMate sagt es dir. In der Datenbank, in Sicherungen oder Exporten sind sie nie."},"es":{"title":"Bloqueo y claves","body":"KontoMate no tiene cuenta ni inicio de sesión. Si otras personas usan este ordenador, activa el bloqueo (Ajustes → Bloqueo de la app): una contraseña y un tiempo tras el cual KontoMate se bloquea. Una contraseña olvidada no se puede recuperar; en ese caso cierra KontoMate y borra lock.json en la carpeta de datos: la app se abre sin bloqueo. El bloqueo no cifra tus archivos. Las claves de bancos, plataformas e IA se guardan en archivos cifrados por el almacén de claves del sistema (Windows DPAPI, llavero de macOS, Linux Secret Service); si no hay ninguno, no están cifradas y KontoMate te lo dice. Nunca están en la base de datos, las copias ni las exportaciones."},"fr":{"title":"Verrouillage et clés","body":"KontoMate n’a ni compte ni connexion. Si d’autres utilisent cet ordinateur, activez le verrouillage (Paramètres → Verrouillage de l’app) : un mot de passe et un délai après lequel KontoMate se verrouille. Un mot de passe oublié ne peut pas être récupéré ; fermez alors KontoMate et supprimez lock.json dans le dossier de données : l’app s’ouvre sans verrou. Le verrouillage ne chiffre pas vos fichiers. Les clés des banques, plateformes et de l’IA sont dans des fichiers chiffrés par le trousseau de votre système (Windows DPAPI, trousseau macOS, Linux Secret Service) ; s’il n’y en a pas, elles ne sont pas chiffrées et KontoMate vous le dit. Elles ne sont jamais dans la base, les sauvegardes ou les exports."},"it":{"title":"Blocco e chiavi","body":"KontoMate non ha account né accesso. Se altri usano questo computer, attiva il blocco (Impostazioni → Blocco dell’app): una password e un tempo dopo il quale KontoMate si blocca. Una password dimenticata non si recupera; in quel caso chiudi KontoMate ed elimina lock.json nella cartella dati: l’app si apre senza blocco. Il blocco non cifra i tuoi file. Le chiavi di banche, piattaforme e IA sono in file cifrati dal portachiavi del sistema (Windows DPAPI, Portachiavi macOS, Linux Secret Service); dove non c’è, non sono cifrate e KontoMate te lo dice. Non sono mai nel database, nei backup o negli export."},"pl":{"title":"Blokada i klucze","body":"KontoMate nie ma konta ani logowania. Jeśli inni używają tego komputera, włącz blokadę (Ustawienia → Blokada aplikacji): hasło i czas, po którym KontoMate się blokuje. Zapomnianego hasła nie da się odzyskać; wtedy zamknij KontoMate i usuń lock.json z folderu danych: aplikacja otworzy się bez blokady. Blokada nie szyfruje plików. Klucze do banków, platform i AI są w plikach szyfrowanych przez systemowy magazyn kluczy (Windows DPAPI, pęk kluczy macOS, Linux Secret Service); gdy go nie ma, nie są szyfrowane, a KontoMate o tym mówi. Nigdy nie ma ich w bazie, kopiach ani eksportach."},"ro":{"title":"Blocare și chei","body":"KontoMate nu are cont și nici autentificare. Dacă și alții folosesc acest computer, activează blocarea (Setări → Blocarea aplicației): o parolă și un timp după care KontoMate se blochează. O parolă uitată nu poate fi recuperată; atunci închide KontoMate și șterge lock.json din folderul de date: aplicația se deschide fără blocare. Blocarea nu criptează fișierele. Cheile pentru bănci, platforme și AI stau în fișiere criptate de depozitul de chei al sistemului (Windows DPAPI, Keychain pe macOS, Linux Secret Service); unde nu există, nu sunt criptate, iar KontoMate îți spune. Nu sunt niciodată în bază, copii sau exporturi."}}},{"slug":"data-safety","tags":"safe,safety,secure,trust,worried,data safe,money moved,read only,open source,local","text":{"en":{"title":"Is my data safe?","body":"Your data is a folder on this computer; there is no KontoMate account or server and nothing is sent to us. KontoMate only reads: it can't pay, transfer, buy or sell. Bank connections can only read, and a platform key that can trade is refused wherever the platform shows its rights (Trading 212 and eToro don't, so create those read-only). Statements are read and dropped; with AI on, a file goes only to the AI provider you chose. The code is public (MIT), so anyone can check these claims. KontoMate talks to the internet only for prices, your own AI provider, the banks and platforms you connected, and update checks."},"bg":{"title":"Сигурни ли са данните ми?","body":"Данните ви са папка на този компютър; няма акаунт или сървър на KontoMate и нищо не се изпраща към нас. KontoMate само чете: не може да плаща, превежда, купува или продава. Връзките с банки само четат, а ключ на платформа, който може да търгува, се отказва навсякъде, където платформата показва правата му (Trading 212 и eToro не ги показват, затова там създайте ключ само за четене). Извлеченията се прочитат и изхвърлят; с включен AI файлът отива само при избрания от вас доставчик. Кодът е публичен (MIT), всеки може да провери това. KontoMate ползва интернет само за цени, вашия AI доставчик, свързаните банки и платформи и проверка за обновления."},"de":{"title":"Sind meine Daten sicher?","body":"Deine Daten sind ein Ordner auf diesem Computer; es gibt kein KontoMate-Konto und keinen Server, und nichts wird an uns gesendet. KontoMate liest nur: Es kann nicht zahlen, überweisen, kaufen oder verkaufen. Bankverbindungen können nur lesen, und ein handelsfähiger Plattformschlüssel wird abgelehnt, wo die Plattform seine Rechte zeigt (Trading 212 und eToro tun das nicht, erstelle diese also nur mit Leserechten). Auszüge werden gelesen und verworfen; mit KI geht eine Datei nur an den von dir gewählten Anbieter. Der Code ist öffentlich (MIT), jeder kann das prüfen. KontoMate geht nur für Preise, deinen KI-Anbieter, verbundene Banken und Plattformen und Update-Prüfungen ins Internet."},"es":{"title":"¿Están seguros mis datos?","body":"Tus datos son una carpeta en este ordenador; no hay cuenta ni servidor de KontoMate y no se nos envía nada. KontoMate solo lee: no puede pagar, transferir, comprar ni vender. Las conexiones bancarias solo leen, y se rechaza una clave de plataforma que pueda operar allí donde la plataforma muestra sus permisos (Trading 212 y eToro no lo hacen, así que créalas de solo lectura). Los extractos se leen y se descartan; con IA, un archivo solo va al proveedor que elegiste. El código es público (MIT), cualquiera puede comprobarlo. KontoMate solo usa internet para precios, tu proveedor de IA, los bancos y plataformas conectados y buscar actualizaciones."},"fr":{"title":"Mes données sont-elles en sécurité ?","body":"Vos données sont un dossier sur cet ordinateur ; il n’y a ni compte ni serveur KontoMate et rien ne nous est envoyé. KontoMate ne fait que lire : il ne peut ni payer, ni virer, ni acheter, ni vendre. Les connexions bancaires ne font que lire, et une clé de plateforme capable de négocier est refusée partout où la plateforme indique ses droits (Trading 212 et eToro ne le font pas : créez ces clés en lecture seule). Les relevés sont lus puis abandonnés ; avec l’IA, un fichier ne va qu’au fournisseur choisi. Le code est public (MIT), chacun peut le vérifier. KontoMate n’utilise internet que pour les prix, votre fournisseur d’IA, les banques et plateformes connectées et la recherche de mises à jour."},"it":{"title":"I miei dati sono al sicuro?","body":"I tuoi dati sono una cartella su questo computer; non c’è un account né un server KontoMate e nulla viene inviato a noi. KontoMate legge soltanto: non può pagare, trasferire, comprare o vendere. Le connessioni bancarie leggono soltanto, e una chiave di piattaforma che può fare trading viene rifiutata dove la piattaforma ne mostra i permessi (Trading 212 ed eToro non lo fanno, quindi creale in sola lettura). Gli estratti vengono letti e scartati; con l’IA un file va solo al fornitore scelto. Il codice è pubblico (MIT), chiunque può verificarlo. KontoMate usa internet solo per prezzi, il tuo fornitore IA, le banche e piattaforme collegate e il controllo aggiornamenti."},"pl":{"title":"Czy moje dane są bezpieczne?","body":"Twoje dane to folder na tym komputerze; nie ma konta ani serwera KontoMate i nic nie jest do nas wysyłane. KontoMate tylko czyta: nie może płacić, przelewać, kupować ani sprzedawać. Połączenia z bankami tylko czytają, a klucz platformy, który może handlować, jest odrzucany tam, gdzie platforma pokazuje jego uprawnienia (Trading 212 i eToro tego nie robią, więc utwórz te klucze tylko do odczytu). Wyciągi są czytane i porzucane; z AI plik trafia tylko do wybranego dostawcy. Kod jest publiczny (MIT), każdy może to sprawdzić. KontoMate łączy się z internetem tylko po ceny, z twoim dostawcą AI, połączonymi bankami i platformami oraz by sprawdzić aktualizacje."},"ro":{"title":"Sunt datele mele în siguranță?","body":"Datele tale sunt un folder pe acest computer; nu există cont sau server KontoMate și nu ni se trimite nimic. KontoMate doar citește: nu poate plăti, transfera, cumpăra sau vinde. Conexiunile cu băncile doar citesc, iar o cheie de platformă care poate tranzacționa e refuzată oriunde platforma îi arată drepturile (Trading 212 și eToro nu le arată, așa că creează aceste chei doar pentru citire). Extrasele sunt citite și abandonate; cu AI, un fișier ajunge doar la furnizorul ales. Codul este public (MIT), oricine îl poate verifica. KontoMate folosește internetul doar pentru prețuri, furnizorul tău AI, băncile și platformele conectate și verificarea actualizărilor."}}},{"slug":"backups","tags":"backup,restore,copy,lost,crash,new computer,move,restore from file","text":{"en":{"title":"Backups and moving to another computer","body":"KontoMate makes a backup every day and before every update of its database (7 daily and 4 weekly copies are kept, on this computer); Settings → Backups → Back up now makes one at once. Restore a backup there too: pick one from the list, or Choose a file… for one from another computer. KontoMate restarts with it and keeps what you had in the backups folder. Bank, platform and AI keys are never in backups, so on a new computer add them again."},"bg":{"title":"Резервни копия и преместване на друг компютър","body":"KontoMate прави резервно копие всеки ден и преди всяко обновяване на базата си (пазят се 7 дневни и 4 седмични, на този компютър); Настройки → Резервни копия → Направи копие сега прави едно веднага. Оттам и възстановявате: изберете копие от списъка или Изберете файл… за копие от друг компютър. KontoMate се рестартира с него и пази досегашните данни в папката с копия. Ключовете за банки, платформи и AI никога не са в копията, затова на нов компютър ги добавете отново."},"de":{"title":"Sicherungen und Umzug auf einen anderen Computer","body":"KontoMate sichert jeden Tag und vor jedem Update seiner Datenbank (7 tägliche und 4 wöchentliche Kopien bleiben, auf diesem Computer); Einstellungen → Sicherungen → Jetzt sichern macht sofort eine. Dort stellst du auch wieder her: eine aus der Liste wählen, oder Datei wählen… für eine von einem anderen Computer. KontoMate startet damit neu und bewahrt die bisherigen Daten im Sicherungsordner auf. Bank-, Plattform- und KI-Schlüssel sind nie in Sicherungen; auf einem neuen Computer füge sie neu hinzu."},"es":{"title":"Copias y cambio de ordenador","body":"KontoMate hace una copia cada día y antes de cada actualización de su base de datos (se guardan 7 diarias y 4 semanales, en este ordenador); Ajustes → Copias de seguridad → Hacer copia ahora hace una al momento. Ahí también restauras: elige una de la lista, o Elegir un archivo… para una de otro ordenador. KontoMate se reinicia con ella y guarda lo que tenías en la carpeta de copias. Las claves de bancos, plataformas e IA nunca van en las copias; en un ordenador nuevo, añádelas otra vez."},"fr":{"title":"Sauvegardes et changement d’ordinateur","body":"KontoMate fait une sauvegarde chaque jour et avant chaque mise à jour de sa base (7 quotidiennes et 4 hebdomadaires sont gardées, sur cet ordinateur) ; Paramètres → Sauvegardes → Sauvegarder maintenant en fait une tout de suite. On y restaure aussi : choisissez-en une dans la liste, ou Choisir un fichier… pour une venant d’un autre ordinateur. KontoMate redémarre avec et garde vos données d’avant dans le dossier des sauvegardes. Les clés des banques, plateformes et de l’IA ne sont jamais dans les sauvegardes : sur un nouvel ordinateur, rajoutez-les."},"it":{"title":"Backup e passaggio a un altro computer","body":"KontoMate fa un backup ogni giorno e prima di ogni aggiornamento del suo database (si tengono 7 giornalieri e 4 settimanali, su questo computer); Impostazioni → Backup → Esegui backup ora ne fa uno subito. Lì puoi anche ripristinare: scegline uno dall’elenco, o Scegli un file… per uno da un altro computer. KontoMate si riavvia con quello e tiene i dati di prima nella cartella dei backup. Le chiavi di banche, piattaforme e IA non sono mai nei backup: su un nuovo computer aggiungile di nuovo."},"pl":{"title":"Kopie zapasowe i przenosiny na inny komputer","body":"KontoMate robi kopię codziennie i przed każdą aktualizacją swojej bazy (zostaje 7 dziennych i 4 tygodniowe, na tym komputerze); Ustawienia → Kopie zapasowe → Utwórz kopię teraz robi jedną od razu. Tam też przywracasz: wybierz kopię z listy albo Wybierz plik… dla kopii z innego komputera. KontoMate uruchomi się z nią ponownie, a dotychczasowe dane odłoży w folderze kopii. Klucze do banków, platform i AI nigdy nie trafiają do kopii, więc na nowym komputerze dodaj je ponownie."},"ro":{"title":"Copii de rezervă și mutarea pe alt computer","body":"KontoMate face o copie în fiecare zi și înainte de fiecare actualizare a bazei sale (se păstrează 7 zilnice și 4 săptămânale, pe acest computer); Setări → Copii de siguranță → Fă o copie acum face una imediat. Tot acolo restaurezi: alege una din listă sau Alege un fișier… pentru una de pe alt computer. KontoMate repornește cu ea și păstrează datele de dinainte în folderul de copii. Cheile pentru bănci, platforme și AI nu sunt niciodată în copii, deci pe un computer nou adaugă-le din nou."}}},{"slug":"ai-apps","tags":"mcp,claude,codex,cursor,ai apps,chatgpt,connect ai","text":{"en":{"title":"Ask Claude, Codex or Cursor about your money (MCP)","body":"Settings → Connect to AI apps shows what to paste into Claude Desktop, Claude Code, Codex or Cursor. Those apps can then read your accounts, transactions, budget, portfolio and reports through KontoMate, and start it if it isn't running. Changes (adding a cash transaction, a category, a price alert, marking a recurring investment done) work only while you turn on \"Allow changes\"; nothing can delete data or move money. What you ask, and what the app reads to answer, goes to its provider, under its terms."},"bg":{"title":"Питайте Claude, Codex или Cursor за парите си (MCP)","body":"Настройки → Свързване с AI приложения показва какво да поставите в Claude Desktop, Claude Code, Codex или Cursor. После тези приложения могат да четат сметките, транзакциите, бюджета, портфейла и отчетите ви чрез KontoMate и да го стартират, ако не работи. Промени (транзакция в брой, категория, ценово известие, отметка на редовна инвестиция) работят само докато е включено „Разреши промени“; нищо не може да изтрие данни или да мести пари. Каквото питате и каквото приложението прочете, за да отговори, отива при неговия доставчик, по условията му."},"de":{"title":"Claude, Codex oder Cursor nach deinem Geld fragen (MCP)","body":"Einstellungen → Mit KI-Apps verbinden zeigt, was du in Claude Desktop, Claude Code, Codex oder Cursor einfügst. Diese Apps können dann über KontoMate deine Konten, Buchungen, dein Budget, Portfolio und deine Berichte lesen und es starten, falls es nicht läuft. Änderungen (Barbuchung, Kategorie, Preisalarm, regelmäßige Investition abhaken) gehen nur, solange „Änderungen erlauben“ an ist; nichts kann Daten löschen oder Geld bewegen. Was du fragst und was die App zum Antworten liest, geht an ihren Anbieter, zu dessen Bedingungen."},"es":{"title":"Pregunta a Claude, Codex o Cursor por tu dinero (MCP)","body":"Ajustes → Conectar con apps de IA muestra qué pegar en Claude Desktop, Claude Code, Codex o Cursor. Esas apps pueden leer tus cuentas, transacciones, presupuesto, cartera e informes a través de KontoMate, y abrirlo si no está en marcha. Los cambios (transacción en efectivo, categoría, alerta de precio, inversión periódica marcada como hecha) solo funcionan mientras «Permitir cambios» está activado; nada puede borrar datos ni mover dinero. Lo que preguntes y lo que la app lea para responder va a su proveedor, según sus condiciones."},"fr":{"title":"Interrogez Claude, Codex ou Cursor sur votre argent (MCP)","body":"Paramètres → Connecter des apps d’IA indique quoi coller dans Claude Desktop, Claude Code, Codex ou Cursor. Ces apps peuvent alors lire vos comptes, transactions, budget, portefeuille et rapports via KontoMate, et le lancer s’il ne tourne pas. Les modifications (transaction en espèces, catégorie, alerte de prix, investissement régulier marqué comme fait) ne marchent que si « Autoriser les modifications » est activé ; rien ne peut supprimer des données ni déplacer d’argent. Ce que vous demandez, et ce que l’app lit pour répondre, va à son fournisseur, selon ses conditions."},"it":{"title":"Chiedi a Claude, Codex o Cursor dei tuoi soldi (MCP)","body":"Impostazioni → Collega app di IA mostra cosa incollare in Claude Desktop, Claude Code, Codex o Cursor. Quelle app possono poi leggere conti, transazioni, budget, portafoglio e report tramite KontoMate, e avviarlo se non è aperto. Le modifiche (transazione in contanti, categoria, avviso di prezzo, investimento ricorrente segnato come fatto) funzionano solo mentre «Consenti modifiche» è attivo; nulla può cancellare dati o spostare denaro. Ciò che chiedi e ciò che l’app legge per rispondere va al suo fornitore, secondo le sue condizioni."},"pl":{"title":"Pytaj Claude, Codex lub Cursor o pieniądze (MCP)","body":"Ustawienia → Połącz z aplikacjami AI pokazuje, co wkleić do Claude Desktop, Claude Code, Codex lub Cursor. Te aplikacje mogą wtedy czytać konta, transakcje, budżet, portfel i raporty przez KontoMate i uruchomić go, gdy nie działa. Zmiany (transakcja gotówkowa, kategoria, alert cenowy, oznaczenie regularnej inwestycji jako wykonanej) działają tylko, gdy włączone jest „Zezwól na zmiany”; nic nie może usuwać danych ani przenosić pieniędzy. To, o co pytasz, i to, co aplikacja przeczyta, by odpowiedzieć, trafia do jej dostawcy, na jego warunkach."},"ro":{"title":"Întreabă Claude, Codex sau Cursor despre bani (MCP)","body":"Setări → Conectează aplicații AI arată ce să lipești în Claude Desktop, Claude Code, Codex sau Cursor. Aceste aplicații pot apoi citi conturile, tranzacțiile, bugetul, portofoliul și rapoartele prin KontoMate și îl pot porni dacă nu rulează. Modificările (tranzacție în numerar, categorie, alertă de preț, investiție recurentă marcată ca făcută) merg doar cât „Permite modificări” e activ; nimic nu poate șterge date sau muta bani. Ce întrebi și ce citește aplicația ca să răspundă ajunge la furnizorul ei, după condițiile lui."}}},{"slug":"privacy-data","tags":"privacy,data,export,delete,gdpr,where,folder,personal data,move,other disk","text":{"en":{"title":"Your data: where it is, export and delete","body":"Everything is in KontoMate's data folder on this computer (Settings → Backups → Open folder); Move… puts it somewhere else, such as another disk. Export everything to one JSON file at any time (Settings → Your data). \"Delete everything\" empties KontoMate after you type the confirmation word; your backups stay, unless you tick \"Delete my backups too\". Uninstalling the app keeps the data folder, so delete it yourself if you want everything gone."},"bg":{"title":"Вашите данни: къде са, експорт и изтриване","body":"Всичко е в папката с данни на KontoMate на този компютър (Настройки → Резервни копия → Отвори папката); Премести… я слага другаде, напр. на друг диск. Експортирайте всичко в един JSON файл по всяко време (Настройки → Вашите данни). „Изтрий всичко“ изпразва KontoMate, след като въведете думата за потвърждение; резервните копия остават, освен ако не отметнете „Изтрий и резервните копия“. Деинсталирането запазва папката с данни, затова я изтрийте сами, ако искате всичко да изчезне."},"de":{"title":"Deine Daten: Ort, Export und Löschen","body":"Alles liegt im Datenordner von KontoMate auf diesem Computer (Einstellungen → Sicherungen → Ordner öffnen); Verschieben… legt ihn woandershin, etwa auf einen anderen Datenträger. Exportiere jederzeit alles in eine JSON-Datei (Einstellungen → Deine Daten). „Alles löschen“ leert KontoMate, nachdem du das Bestätigungswort eingibst; Sicherungen bleiben, außer du hakst „Auch meine Sicherungen löschen“ an. Beim Deinstallieren bleibt der Datenordner erhalten, lösche ihn also selbst, wenn alles weg soll."},"es":{"title":"Tus datos: dónde están, exportar y borrar","body":"Todo está en la carpeta de datos de KontoMate en este ordenador (Ajustes → Copias de seguridad → Abrir carpeta); Mover… la lleva a otro sitio, por ejemplo otro disco. Exporta todo a un archivo JSON cuando quieras (Ajustes → Tus datos). «Eliminar todo» vacía KontoMate tras escribir la palabra de confirmación; las copias se quedan, salvo que marques «Borrar también mis copias». Desinstalar mantiene la carpeta de datos, así que bórrala tú si quieres que todo desaparezca."},"fr":{"title":"Vos données : emplacement, export et suppression","body":"Tout est dans le dossier de données de KontoMate sur cet ordinateur (Paramètres → Sauvegardes → Ouvrir le dossier) ; Déplacer… le met ailleurs, par exemple sur un autre disque. Exportez tout dans un fichier JSON à tout moment (Paramètres → Vos données). « Tout supprimer » vide KontoMate après saisie du mot de confirmation ; les sauvegardes restent, sauf si vous cochez « Supprimer aussi mes sauvegardes ». La désinstallation garde le dossier de données : supprimez-le vous-même pour tout effacer."},"it":{"title":"I tuoi dati: dove sono, export e cancellazione","body":"Tutto è nella cartella dati di KontoMate su questo computer (Impostazioni → Backup → Apri cartella); Sposta… la mette altrove, ad esempio su un altro disco. Esporta tutto in un file JSON quando vuoi (Impostazioni → I tuoi dati). «Elimina tutto» svuota KontoMate dopo aver scritto la parola di conferma; i backup restano, a meno che tu non spunti «Cancella anche i miei backup». Disinstallare mantiene la cartella dati, quindi cancellala tu se vuoi eliminare tutto."},"pl":{"title":"Twoje dane: gdzie są, eksport i usunięcie","body":"Wszystko jest w folderze danych KontoMate na tym komputerze (Ustawienia → Kopie zapasowe → Otwórz folder); Przenieś… umieszcza go gdzie indziej, np. na innym dysku. Eksportuj wszystko do jednego pliku JSON w każdej chwili (Ustawienia → Twoje dane). „Usuń wszystko” opróżnia KontoMate po wpisaniu słowa potwierdzenia; kopie zostają, chyba że zaznaczysz „Usuń też kopie zapasowe”. Odinstalowanie zachowuje folder danych, więc usuń go sam, jeśli chcesz, by wszystko zniknęło."},"ro":{"title":"Datele tale: unde sunt, export și ștergere","body":"Totul e în folderul de date KontoMate pe acest computer (Setări → Copii de siguranță → Deschide folderul); Mută… îl pune în altă parte, de exemplu pe alt disc. Exportă totul într-un fișier JSON oricând (Setări → Datele tale). „Șterge tot” golește KontoMate după ce scrii cuvântul de confirmare; copiile rămân, dacă nu bifezi „Șterge și copiile de rezervă”. Dezinstalarea păstrează folderul de date, așa că șterge-l tu dacă vrei să dispară totul."}}},{"slug":"car-property","tags":"car,property,home,flat,rent,insurance,vignette,costs,vehicle","text":{"en":{"title":"Car and Property","body":"Car and Property track costs per car or home month by month against a budget: from bank payments the AI marks, or typed in, plus rent received and date reminders (insurance, vignette, tax…). With several cars or homes, choose in a cost's dialog where payments to that payee go from now on."},"bg":{"title":"Кола и Имот","body":"Кола и Имот следят разходите за всяка кола или жилище месец по месец спрямо бюджет: от банкови плащания, които AI отбелязва, или въведени ръчно, плюс получен наем и напомняния за дати (застраховка, винетка, данък…). При няколко коли или жилища изберете в прозореца на разхода къде да отиват плащанията към този получател занапред."},"de":{"title":"Auto und Immobilie","body":"Auto und Immobilie erfassen Kosten je Auto oder Wohnung Monat für Monat gegen ein Budget: aus Bankzahlungen, die die KI markiert, oder eingetippt, dazu erhaltene Miete und Termin-Erinnerungen (Versicherung, Vignette, Steuer…). Bei mehreren Autos oder Wohnungen wähle im Kostendialog, wohin Zahlungen an diesen Empfänger künftig gehen."},"es":{"title":"Coche y Vivienda","body":"Coche y Vivienda siguen los costes por coche o vivienda mes a mes frente a un presupuesto: de pagos bancarios que marca la IA, o escritos a mano, más el alquiler cobrado y recordatorios de fechas (seguro, viñeta, impuesto…). Con varios coches o viviendas, elige en el diálogo del coste a dónde van desde ahora los pagos a ese beneficiario."},"fr":{"title":"Voiture et Logement","body":"Voiture et Logement suivent les coûts par voiture ou logement mois par mois face à un budget : depuis les paiements bancaires repérés par l’IA, ou saisis, plus les loyers reçus et des rappels de dates (assurance, vignette, taxe…). Avec plusieurs voitures ou logements, choisissez dans la fenêtre d’un coût où iront désormais les paiements à ce bénéficiaire."},"it":{"title":"Auto e Immobili","body":"Auto e Immobili seguono i costi per auto o casa mese per mese rispetto a un budget: dai pagamenti bancari segnati dall’IA, o inseriti a mano, più l’affitto ricevuto e promemoria di date (assicurazione, vignetta, tassa…). Con più auto o case, scegli nella finestra di un costo dove vanno d’ora in poi i pagamenti a quel beneficiario."},"pl":{"title":"Samochód i Nieruchomość","body":"Samochód i Nieruchomość śledzą koszty każdego auta lub mieszkania miesiąc po miesiącu względem budżetu: z płatności bankowych oznaczonych przez AI lub wpisanych ręcznie, plus otrzymany czynsz i przypomnienia o terminach (ubezpieczenie, winieta, podatek…). Przy kilku autach lub mieszkaniach wybierz w oknie kosztu, dokąd mają odtąd trafiać płatności do tego odbiorcy."},"ro":{"title":"Mașină și Locuință","body":"Mașină și Locuință urmăresc costurile pe mașină sau locuință lună de lună față de un buget: din plățile bancare marcate de AI sau introduse manual, plus chiria primită și mementouri de date (asigurare, rovinietă, taxă…). Cu mai multe mașini sau locuințe, alege în fereastra costului unde merg de acum plățile către acel beneficiar."}}},{"slug":"about-contact","tags":"about,contact,who,hadesflow,feedback,bug,github,open source,license,advice","text":{"en":{"title":"About KontoMate","body":"KontoMate is a free, open-source (MIT) money tracker made by HadesFlow: bank accounts, investments, crypto, gold and cash on one screen, in 8 languages, running on your own computer. It is not a bank, broker or investment adviser, and nothing in it is investment advice: the assistant states facts about your own money, never recommendations. Found a bug or have an idea? Use Send feedback in the menu, or open an issue on GitHub."},"bg":{"title":"За KontoMate","body":"KontoMate е безплатен тракер за пари с отворен код (MIT), създаден от HadesFlow: банкови сметки, инвестиции, крипто, злато и пари в брой на един екран, на 8 езика, работещ на вашия компютър. Не е банка, брокер или инвестиционен съветник и нищо в него не е инвестиционен съвет: асистентът казва факти за собствените ви пари, никога препоръки. Намерихте грешка или имате идея? Използвайте Изпрати отзив в менюто или отворете issue в GitHub."},"de":{"title":"Über KontoMate","body":"KontoMate ist ein kostenloser Open-Source-Geldtracker (MIT) von HadesFlow: Bankkonten, Anlagen, Krypto, Gold und Bargeld auf einem Bildschirm, in 8 Sprachen, auf deinem eigenen Computer. Es ist keine Bank, kein Broker und keine Anlageberatung, und nichts darin ist Anlageberatung: Der Assistent nennt Fakten über dein Geld, nie Empfehlungen. Fehler gefunden oder eine Idee? Nutze Feedback senden im Menü oder eröffne ein Issue auf GitHub."},"es":{"title":"Acerca de KontoMate","body":"KontoMate es un gestor de dinero gratuito y de código abierto (MIT) creado por HadesFlow: cuentas, inversiones, cripto, oro y efectivo en una pantalla, en 8 idiomas, en tu propio ordenador. No es un banco, bróker ni asesor de inversión, y nada en él es asesoramiento: el asistente da hechos sobre tu dinero, nunca recomendaciones. ¿Un error o una idea? Usa Enviar comentarios en el menú o abre un issue en GitHub."},"fr":{"title":"À propos de KontoMate","body":"KontoMate est un suivi d’argent gratuit et open source (MIT) créé par HadesFlow : comptes, placements, crypto, or et espèces sur un écran, en 8 langues, sur votre propre ordinateur. Ce n’est ni une banque, ni un courtier, ni un conseiller, et rien n’y est un conseil en investissement : l’assistant donne des faits sur votre argent, jamais de recommandations. Un bug ou une idée ? Utilisez Envoyer un avis dans le menu ou ouvrez une issue sur GitHub."},"it":{"title":"Informazioni su KontoMate","body":"KontoMate è un tracker di denaro gratuito e open source (MIT) creato da HadesFlow: conti, investimenti, cripto, oro e contanti in una schermata, in 8 lingue, sul tuo computer. Non è una banca, un broker o un consulente, e nulla al suo interno è consulenza: l’assistente dà fatti sui tuoi soldi, mai raccomandazioni. Un bug o un’idea? Usa Invia feedback nel menu o apri una issue su GitHub."},"pl":{"title":"O KontoMate","body":"KontoMate to darmowy tracker pieniędzy z otwartym kodem (MIT) od HadesFlow: konta, inwestycje, krypto, złoto i gotówka na jednym ekranie, w 8 językach, na twoim komputerze. Nie jest bankiem, brokerem ani doradcą, a nic w nim nie jest poradą inwestycyjną: asystent podaje fakty o twoich pieniądzach, nigdy rekomendacje. Błąd albo pomysł? Użyj Wyślij opinię w menu lub otwórz issue na GitHubie."},"ro":{"title":"Despre KontoMate","body":"KontoMate este un tracker de bani gratuit și open source (MIT) făcut de HadesFlow: conturi, investiții, cripto, aur și numerar pe un ecran, în 8 limbi, pe propriul computer. Nu este bancă, broker sau consultant, iar nimic din el nu e sfat de investiții: asistentul spune fapte despre banii tăi, niciodată recomandări. Ai găsit o eroare sau ai o idee? Folosește Trimite feedback din meniu sau deschide un issue pe GitHub."}}}]$help$::jsonb) WITH ORDINALITY x(a, o), jsonb_each(a->'text') t
$$;
-- END GENERATED api.help_articles --

-- { q?, lang? } → { items: [{ slug, title, body }] } in lang (else the account's language; English where an
-- article has no translation): every article without q (the Support page lists them), else the 5 that match the
-- most words of q, in that language or in English (title and tags count more than the body).
CREATE OR REPLACE FUNCTION api.f_support__articles(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH lang AS (
    SELECT CASE WHEN p->>'lang' IN ('en', 'bg', 'de', 'es', 'fr', 'it', 'pl', 'ro') THEN p->>'lang' ELSE api.lang() END AS l
  ), words AS (
    SELECT DISTINCT w FROM regexp_split_to_table(lower(left(coalesce(p->>'q', ''), 300)), '[[:space:][:punct:]]+') w WHERE length(w) >= 3
  ), arts AS (
    SELECT e.slug, e.ord, coalesce(x.title, e.title) AS title, coalesce(x.body, e.body) AS body,
      lower(coalesce(x.title, '') || ' ' || e.title || ' ' || e.tags) AS head, lower(coalesce(x.body, '') || ' ' || e.body) AS text
    FROM api.help_articles() e
    LEFT JOIN api.help_articles() x ON x.slug = e.slug AND x.lang = (SELECT l FROM lang) AND x.lang <> 'en'
    WHERE e.lang = 'en'
  ), scored AS (
    SELECT a.slug, a.title, a.body, a.ord,
      (SELECT coalesce(sum(CASE WHEN a.head LIKE '%' || w || '%' THEN 3 ELSE 0 END
        + CASE WHEN a.text LIKE '%' || w || '%' THEN 1 ELSE 0 END), 0) FROM words) AS score
    FROM arts a
  )
  SELECT jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('slug', slug, 'title', title, 'body', body) ORDER BY score DESC, ord), '[]'))
  FROM (SELECT * FROM scored
        WHERE NOT EXISTS (SELECT 1 FROM words) OR score > 0
        ORDER BY score DESC, ord
        LIMIT CASE WHEN EXISTS (SELECT 1 FROM words) THEN 5 ELSE 100 END) s
$$;

-- ===========================================================================
-- transfers.* : money moved between the owner's own accounts (26.11.2026)
-- ===========================================================================
-- With statements imported by hand, moving money from the current account to savings shows as an expense
-- in one statement and income in the other. A suggested pair is money out of one account and the same
-- money into another within a few days; the owner links it (both become a transfer) or turns it down.

-- Same currency: the same amount to the cent. Different currencies: within 2% in EUR (exchange spread).
CREATE OR REPLACE FUNCTION api.transfer_amounts_match(out_amount numeric, out_cur text, in_amount numeric, in_cur text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT out_amount < 0 AND in_amount > 0 AND CASE WHEN upper(out_cur) = upper(in_cur) THEN in_amount = -out_amount
    ELSE abs(api.to_eur(in_amount, in_cur) + api.to_eur(out_amount, out_cur)) <= greatest(0.02 * abs(api.to_eur(in_amount, in_cur)), 0.5) END
$$;

-- Suggested pairs: each transaction in at most one pair (the closest date wins), never one the owner
-- turned down, never one the owner put in an income or expense category by hand. A credit card top-up may
-- reach the card up to 10 days after it left the other account.
-- Evidence (02.12.2026): same amount and dates alone matched card purchases (Apple Pay at a café, fuel, flights)
-- with unrelated money coming into another account. A pair is suggested only when both sides are uncategorised
-- or in a transfer category, or when its text says transfer: one side names the other account's bank
-- ("Revolut" on the card payment of a top-up), or a transfer word. A fee never counts as evidence.
-- Bounded (security audit run-2, lead #5): the newest 3000 eligible rows only, and pairs are found by joining
-- each outflow's possible dates to the inflows' dates (a hash join), not by comparing every row with every other;
-- the cross-currency branch used to have no equality key at all, so one owner could make the hourly alert job
-- time out for everyone.
-- One name on both sides, or the user's own (setting own_names) on one, says it too: a statement shows who sent the
-- money, and between own accounts that is the user. So a pair is still suggested after a rule or the AI filed one side.
-- Text that points at a transfer between own accounts: one side names the other side's bank, or a transfer
-- word appears (several languages). Fees and commissions are never evidence.
CREATE OR REPLACE FUNCTION api.transfer_evidence(out_txt text, in_txt text, out_bank text, in_bank text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT NOT (out_txt ~ '(fee|такса|commission|комисион|gebühr|frais|comisi|opłat|commission)'
           OR in_txt ~ '(fee|такса|commission|комисион|gebühr|frais|comisi|opłat)')
    AND ((length(in_bank) >= 3 AND position(in_bank IN out_txt) > 0)
      OR (length(out_bank) >= 3 AND position(out_bank IN in_txt) > 0)
      OR (out_txt || ' ' || in_txt) ~ '(transfer|top.?up|превод|захранване|погасяване|repayment|own account|собствена сметка|between accounts|überweisung|umbuchung|virement|transferencia|przelew|bonifico|giroconto|transfer intern)')
$$;

-- The user's own name as the banks write it, up to 5 spellings (setting own_names; none until the user gives it).
CREATE OR REPLACE FUNCTION api.own_names() RETURNS jsonb
LANGUAGE sql STABLE AS $$ SELECT coalesce((SELECT value FROM user_settings WHERE key = 'own_names'), '[]') $$;

CREATE OR REPLACE FUNCTION api.transfer_candidates(p_days int DEFAULT 5) RETURNS TABLE (out_id bigint, in_id bigint, days int)
LANGUAGE sql STABLE AS $$
  WITH own AS MATERIALIZED (SELECT string_to_array(api.norm_text(n), ' ') AS name FROM jsonb_array_elements_text(api.own_names()) n),
  t AS MATERIALIZED (
    SELECT x.*, string_to_array(api.norm_text(x.txt), ' ') AS words,
      -- Two to four words, as a name has: the other party, or without one the text.
      CASE WHEN api.norm_text(x.who) ~ '^[[:alpha:]]{2,}( [[:alpha:]]{2,}){1,3}$' THEN string_to_array(api.norm_text(x.who), ' ') END AS name
    FROM (
      SELECT t.id, t.account_id, t.booked_at, t.amount, upper(t.currency) AS currency, api.to_eur(t.amount, t.currency) AS eur,
        coalesce(nullif(btrim(t.counterparty), ''), t.description) AS who,
        CASE WHEN a.kind = 'credit_card' THEN greatest(p_days, 10) ELSE p_days END AS window_days,
        coalesce(t.category_kind, 'transfer') = 'transfer' AS cat_ok,
        lower(coalesce(t.description, '') || ' ' || coalesce(t.counterparty, '')) AS txt,
        lower(coalesce(t.platform, '')) AS bank
      FROM api.v_transactions t JOIN accounts a ON a.id = t.account_id
      WHERE NOT t.is_pending AND NOT t.direction_unknown AND t.transfer_peer_id IS NULL AND t.booked_at >= current_date - 400 AND t.amount <> 0
        AND NOT (coalesce(t.category_source, '') = 'user' AND coalesce(t.category_kind, '') <> 'transfer')
      ORDER BY t.booked_at DESC, t.id DESC
      LIMIT 3000
    ) x
  ), i AS (  -- the incoming ones by day: far fewer than the payments
    SELECT t.*, t.booked_at + d AS day
    FROM t, generate_series(-greatest(p_days, 10), greatest(p_days, 10)) AS d
    WHERE t.amount > 0
  ), pairs AS (
    SELECT o.id AS out_id, i.id AS in_id, abs(i.booked_at - o.booked_at) AS days
    FROM i JOIN t o ON o.booked_at = i.day AND o.amount < 0 AND o.account_id <> i.account_id
    WHERE abs(i.booked_at - o.booked_at) <= greatest(o.window_days, i.window_days)
      AND CASE WHEN i.currency = o.currency THEN i.amount = -o.amount
               ELSE abs(i.eur + o.eur) <= greatest(0.02 * abs(i.eur), 0.5) END
      AND ((o.cat_ok AND i.cat_ok) OR api.transfer_evidence(o.txt || CASE WHEN i.words @> o.name OR o.words @> i.name
        OR EXISTS (SELECT 1 FROM own WHERE o.words @> own.name OR i.words @> own.name) THEN ' own account' ELSE '' END, i.txt, o.bank, i.bank))
  ), ranked AS (
    SELECT p.*, row_number() OVER (PARTITION BY p.out_id ORDER BY p.days, p.in_id) AS ro,
      row_number() OVER (PARTITION BY p.in_id ORDER BY p.days, p.out_id) AS ri
    FROM pairs p
    WHERE NOT EXISTS (SELECT 1 FROM transfer_rejections r WHERE r.out_id = p.out_id AND r.in_id = p.in_id)
  )
  SELECT out_id, in_id, days FROM ranked WHERE ro = 1 AND ri = 1
$$;

-- The newest 50 suggested pairs: { items: [{ out, in, days }], total }.
CREATE OR REPLACE FUNCTION api.f_transfers__candidates(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH cand AS MATERIALIZED (SELECT * FROM api.transfer_candidates()),
  side AS (
    SELECT t.id, t.booked_at, jsonb_build_object('id', t.id, 'account_id', t.account_id, 'account_name', t.account_name,
      'booked_at', t.booked_at, 'amount', t.amount, 'currency', t.currency, 'amount_eur', t.amount_eur,
      'description', t.description, 'counterparty', t.counterparty) AS j
    FROM api.v_transactions t
    WHERE t.id IN (SELECT out_id FROM cand UNION ALL SELECT in_id FROM cand)
  ), c AS (
    SELECT c.days, o.id AS oid, o.booked_at AS d, o.j AS oj, i.j AS ij FROM cand c
    JOIN side o ON o.id = c.out_id JOIN side i ON i.id = c.in_id
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM c), 'items', coalesce((
    SELECT jsonb_agg(jsonb_build_object('out', x.oj, 'in', x.ij, 'days', x.days) ORDER BY x.d DESC, x.oid DESC)
    FROM (SELECT * FROM c ORDER BY d DESC, oid DESC LIMIT 50) x), '[]'))
$$;

-- The category a linked transfer gets: "Вътрешен превод" (own accounts), else the first transfer category,
-- else a new "Вътрешен превод" when the owner deleted them all.
CREATE OR REPLACE FUNCTION api.transfer_category() RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE cat bigint;
BEGIN
  SELECT id INTO cat FROM categories WHERE kind = 'transfer' ORDER BY (name = 'Вътрешен превод') DESC, is_archived, sort_order, id LIMIT 1;
  IF cat IS NULL THEN
    INSERT INTO categories (name, kind, icon, sort_order) VALUES ('Вътрешен превод', 'transfer', 'arrow-left-right', 300)
    ON CONFLICT (user_id, name) DO NOTHING RETURNING id INTO cat;
  END IF;
  IF cat IS NULL THEN PERFORM api.fail('no_transfer_category'); END IF;
  RETURN cat;
END $$;

-- Links money out of one account with money into another: { out_id, in_id }. Both become a transfer
-- (set by the owner, so neither the rules nor the AI change them) and point at each other.
-- One user's transfer changes run one at a time (04.12.2026): tapping Link on several suggestions quickly sent
-- them in parallel, and a user reported internal errors. A transaction-scoped advisory lock per user queues them.
CREATE OR REPLACE FUNCTION api.transfer_lock() RETURNS void
LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(hashtextextended('kontomate:transfers:' || api.uid()::text, 0)) $$;

CREATE OR REPLACE FUNCTION api.f_transfers__link(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE o transactions; i transactions; cat bigint;
BEGIN
  PERFORM api.transfer_lock();
  SELECT * INTO o FROM transactions WHERE id = api.req_num(p, 'out_id')::bigint FOR UPDATE;
  SELECT * INTO i FROM transactions WHERE id = api.req_num(p, 'in_id')::bigint FOR UPDATE;
  IF o.id IS NULL OR i.id IS NULL THEN PERFORM api.fail('transaction_not_found'); END IF;
  IF o.account_id = i.account_id OR abs(i.booked_at - o.booked_at) > 30
     OR NOT api.transfer_amounts_match(o.amount, o.currency, i.amount, i.currency) THEN
    PERFORM api.fail('not_a_transfer');
  END IF;
  IF o.transfer_peer_id IS NOT NULL OR i.transfer_peer_id IS NOT NULL THEN PERFORM api.fail('transfer_already_linked'); END IF;
  cat := api.transfer_category();
  UPDATE transactions SET transfer_peer_id = i.id, category_id = cat, category_source = 'user' WHERE id = o.id;
  UPDATE transactions SET transfer_peer_id = o.id, category_id = cat, category_source = 'user', direction_unknown = false WHERE id = i.id;
  DELETE FROM transfer_rejections WHERE out_id = o.id AND in_id = i.id;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Unlinks a transfer: { id } (either side). Both go back to the rules and the AI categoriser, and the pair
-- is not suggested again.
CREATE OR REPLACE FUNCTION api.f_transfers__unlink(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE t transactions;
BEGIN
  PERFORM api.transfer_lock();
  SELECT * INTO t FROM transactions WHERE id = api.req_num(p, 'id')::bigint;
  IF t.id IS NULL THEN PERFORM api.fail('transaction_not_found'); END IF;
  IF t.transfer_peer_id IS NULL THEN PERFORM api.fail('transfer_not_linked'); END IF;
  UPDATE transactions SET transfer_peer_id = NULL, category_id = NULL, category_source = NULL WHERE id IN (t.id, t.transfer_peer_id);
  INSERT INTO transfer_rejections (out_id, in_id)
  SELECT CASE WHEN t.amount < 0 THEN t.id ELSE t.transfer_peer_id END, CASE WHEN t.amount < 0 THEN t.transfer_peer_id ELSE t.id END
  ON CONFLICT DO NOTHING;
  PERFORM api.apply_category_rules(ARRAY[t.id, t.transfer_peer_id]);
  RETURN jsonb_build_object('ok', true);
END $$;

-- "Not a transfer": { out_id, in_id }. The pair is never suggested again.
CREATE OR REPLACE FUNCTION api.f_transfers__dismiss(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE o_id bigint := api.req_num(p, 'out_id')::bigint; i_id bigint := api.req_num(p, 'in_id')::bigint;
BEGIN
  PERFORM api.transfer_lock();
  IF (SELECT count(*) FROM transactions WHERE id IN (o_id, i_id)) < 2 THEN PERFORM api.fail('transaction_not_found'); END IF;
  INSERT INTO transfer_rejections (out_id, in_id) VALUES (o_id, i_id) ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ===========================================================================
-- Statement coverage (26.11.2026): which months of each bank account have data
-- ===========================================================================
-- A month is covered when the account has a booked transaction in it, or an imported statement's dates
-- reach into it. From the account's first month (at most p_months back) to last month; the current month
-- is still running and is never "missing".
CREATE OR REPLACE FUNCTION api.coverage_months(p_months int DEFAULT 12) RETURNS TABLE (account_id bigint, period date, covered boolean)
LANGUAGE sql STABLE AS $$
  WITH acc AS (
    SELECT a.id FROM accounts a JOIN connections c ON c.id = a.connection_id
    WHERE a.kind IN ('bank', 'credit_card') AND NOT a.is_hidden AND c.provider = 'import'
  ), have AS (
    SELECT t.account_id, date_trunc('month', t.booked_at)::date AS m FROM transactions t
    WHERE t.account_id IN (SELECT id FROM acc) AND NOT t.is_pending
    UNION
    SELECT f.account_id, g::date FROM imported_files f,
      generate_series(date_trunc('month', f.period_from), date_trunc('month', f.period_to), interval '1 month') g
    WHERE f.account_id IN (SELECT id FROM acc) AND f.period_from IS NOT NULL AND f.period_to IS NOT NULL
      AND f.period_to >= f.period_from AND f.period_to - f.period_from < 3700
  ), span AS (
    SELECT h.account_id, greatest(min(h.m), (date_trunc('month', current_date) - make_interval(months => p_months))::date) AS first_m
    FROM have h GROUP BY h.account_id
  )
  SELECT s.account_id, g::date, EXISTS (SELECT 1 FROM have h WHERE h.account_id = s.account_id AND h.m = g::date)
  FROM span s, generate_series(s.first_m, (date_trunc('month', current_date) - interval '1 month')::date, interval '1 month') g
$$;

-- The Import page's coverage: { missing_total, items: [{ account_id, account_name, platform, provider,
-- currency, last_date, missing, months: [{ period 'YYYY-MM', covered }] }] }, last 12 months.
CREATE OR REPLACE FUNCTION api.f_imports__coverage(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH m AS (SELECT * FROM api.coverage_months(12)),
  a AS (
    SELECT a.id, a.name, a.currency, c.provider, c.name AS platform,
      (SELECT max(t.booked_at) FROM transactions t WHERE t.account_id = a.id AND NOT t.is_pending) AS last_date
    FROM accounts a JOIN connections c ON c.id = a.connection_id
    WHERE a.id IN (SELECT account_id FROM m)
  )
  SELECT jsonb_build_object(
    'missing_total', (SELECT count(*) FROM m WHERE NOT covered),
    'items', coalesce(jsonb_agg(jsonb_build_object(
      'account_id', a.id, 'account_name', a.name, 'platform', a.platform, 'provider', a.provider, 'currency', a.currency,
      'last_date', a.last_date,
      'missing', (SELECT count(*) FROM m WHERE m.account_id = a.id AND NOT m.covered),
      'months', (SELECT jsonb_agg(jsonb_build_object('period', to_char(m.period, 'YYYY-MM'), 'covered', m.covered) ORDER BY m.period)
                 FROM m WHERE m.account_id = a.id)
    ) ORDER BY a.name, a.id), '[]'))
  FROM a
$$;

-- ===========================================================================
-- Cash flow chart (26.11.2026): where the money came from and where it went, for the Dashboard's Sankey
-- ===========================================================================
-- { days: 30|90|365 } → { from, to, income_eur, expenses_eur, net_eur, income: [{name, eur}], expenses: [{name, eur}],
-- refunds_eur, returned_eur }.
-- Transfers (own accounts, investments, friends) are left out. The biggest 5 income and 8 expense categories,
-- the rest as "other"; name null = uncategorised. Names are as stored (seed names in Bulgarian, shown with
-- the app's translation).
-- A category that got back more than was spent in it has no bar: refunds_eur is what such categories got back, so
-- expenses = expenses_eur + refunds_eur. returned_eur is the same for income (income = income_eur + returned_eur).
CREATE OR REPLACE FUNCTION api.f_dashboard__cashflow(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  days int := coalesce(nullif(p->>'days', '')::int, 90);
  d_to date := current_date;
  d_from date;
  res jsonb;
BEGIN
  IF days NOT IN (30, 90, 365) THEN PERFORM api.fail('invalid_period'); END IF;
  d_from := current_date - days + 1;
  WITH net AS (
    SELECT t.flow AS dir, t.category_name AS name, sum(t.flow_eur) AS eur
    FROM api.v_transactions t
    WHERE t.booked_at BETWEEN d_from AND d_to AND NOT t.is_pending AND t.flow <> 'transfer'
    GROUP BY 1, 2
  ), t AS (SELECT * FROM net WHERE eur > 0),
  g AS (
    SELECT dir, name, eur, row_number() OVER (PARTITION BY dir ORDER BY eur DESC, name) AS rn FROM t
  ), top AS (
    SELECT dir, CASE WHEN rn <= CASE dir WHEN 'income' THEN 5 ELSE 8 END THEN name ELSE '__other' END AS name,
      sum(eur) AS eur, min(rn) AS rn
    FROM g GROUP BY 1, 2
  )
  SELECT jsonb_build_object(
    'from', d_from, 'to', d_to,
    'income_eur', round(coalesce((SELECT sum(eur) FROM net WHERE dir = 'income'), 0), 2),
    'expenses_eur', round(coalesce((SELECT sum(eur) FROM net WHERE dir = 'expense'), 0), 2),
    'net_eur', round(coalesce((SELECT sum(CASE dir WHEN 'income' THEN eur ELSE -eur END) FROM net), 0), 2),
    'income', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'eur', round(eur, 2)) ORDER BY rn) FROM top WHERE dir = 'income'), '[]'),
    'expenses', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'eur', round(eur, 2)) ORDER BY rn) FROM top WHERE dir = 'expense'), '[]'),
    'refunds_eur', round(coalesce(-(SELECT sum(eur) FROM net WHERE dir = 'expense' AND eur < 0), 0), 2),
    'returned_eur', round(coalesce(-(SELECT sum(eur) FROM net WHERE dir = 'income' AND eur < 0), 0), 2)
  ) INTO res;
  RETURN res;
END $$;

-- ===========================================================================
-- Insights (26.11.2026): facts about the owner's money, as notifications. Never advice.
-- ===========================================================================
-- Spending: a category's spending this month so far against the same days of the last 3 months (bills
-- left out, from day 10, at most 3 a month). Savings rate: last month against the 3 before (10 points or
-- more). Net worth: a round milestone passed for the first time. Fees: what bank fees cost last month.
-- Last month counts only once its last days are in the data (statements are imported by hand).
-- Only with the setting insights_enabled = true (off by default since 04.12.2026, owner decision). p_today: the day to look from (tests).
CREATE OR REPLACE FUNCTION api.insights_now(p_today date DEFAULT current_date) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  res jsonb := '[]'; n jsonb; r record;
  m_start date := date_trunc('month', p_today)::date;
  prev_start date := (date_trunc('month', p_today) - interval '1 month')::date;
  per text := to_char(p_today, 'YYYY-MM');
  prev_per text := to_char(date_trunc('month', p_today) - interval '1 month', 'YYYY-MM');
  dom int := extract(day FROM p_today)::int;
  first_tx date := (SELECT min(booked_at) FROM transactions WHERE NOT is_pending);
  prev_complete boolean;
  v_rate numeric; v_avg numeric; v_months int;
  nw numeric; best numeric; mile numeric;
  fees numeric; fees_year numeric;
BEGIN
  IF NOT coalesce((api.setting('insights_enabled') #>> '{}')::boolean, false) THEN RETURN res; END IF;
  prev_complete := EXISTS (SELECT 1 FROM transactions WHERE NOT is_pending AND booked_at >= m_start - 5 AND booked_at < m_start);

  -- Spending above the usual pace
  IF first_tx IS NOT NULL AND dom >= 10 AND first_tx <= (m_start - interval '3 months')::date + 7 THEN
    FOR r IN
      WITH x AS (
        SELECT t.category_id, t.category_name, t.booked_at, t.flow_eur AS eur
        FROM api.v_transactions t
        WHERE NOT t.is_pending AND t.category_kind = 'expense'
          AND t.booked_at >= (m_start - interval '3 months')::date AND t.booked_at <= p_today
          AND extract(day FROM t.booked_at) <= dom
          AND NOT EXISTS (SELECT 1 FROM detected_subscriptions s WHERE s.status = 'active'
                          AND s.merchant_key = api.merchant_key(t.counterparty, t.description))
      ), s AS (
        SELECT category_id, max(category_name) AS name,
          coalesce(sum(eur) FILTER (WHERE booked_at >= m_start), 0) AS now_eur,
          coalesce(sum(eur) FILTER (WHERE booked_at < m_start), 0) / 3 AS usual_eur
        FROM x GROUP BY category_id
      )
      SELECT * FROM s
      WHERE usual_eur >= 50 AND now_eur >= usual_eur * 1.25 AND now_eur - usual_eur >= 30
        AND NOT EXISTS (SELECT 1 FROM notifications WHERE dedupe_key = 'insight:spending:' || s.category_id || ':' || per)
      ORDER BY now_eur - usual_eur DESC
      LIMIT greatest(0, 3 - (SELECT count(*) FROM notifications WHERE dedupe_key LIKE 'insight:spending:%:' || per))
    LOOP
      n := api.notify('insight', api.tpl('insight.spending.title', jsonb_build_object('category', api.seed_name(r.name))),
        api.tpl('insight.spending.body', jsonb_build_object('spent', api.fmt_money(round(r.now_eur, 2)),
          'usual', api.fmt_money(round(r.usual_eur, 2)), 'pct', round((r.now_eur / r.usual_eur - 1) * 100))),
        '/budget', 'insight:spending:' || r.category_id || ':' || per);
      IF n IS NOT NULL THEN res := res || n; END IF;
    END LOOP;
  END IF;

  -- Savings rate of last month against the 3 months before it
  IF prev_complete AND dom >= 3 AND first_tx <= (prev_start - interval '3 months')::date + 7 THEN
    WITH mon AS (
      SELECT date_trunc('month', booked_at)::date AS m,
        sum(flow_eur) FILTER (WHERE flow = 'income') AS inc, coalesce(sum(flow_eur) FILTER (WHERE flow = 'expense'), 0) AS outg
      FROM api.v_transactions
      WHERE NOT is_pending AND booked_at >= (prev_start - interval '3 months')::date AND booked_at < m_start
      GROUP BY 1
    ), rate AS (SELECT m, (inc - outg) / inc AS saved FROM mon WHERE inc > 0)
    SELECT (SELECT saved FROM rate WHERE m = prev_start), (SELECT avg(saved) FROM rate WHERE m < prev_start),
      (SELECT count(*) FROM rate WHERE m < prev_start)
    INTO v_rate, v_avg, v_months;
    IF v_rate IS NOT NULL AND v_months = 3 AND abs(v_rate - v_avg) >= 0.10 THEN
      n := api.notify('insight',
        CASE WHEN v_rate < 0 THEN api.tpl('insight.savings.titleNegative', jsonb_build_object('month', api.fmt_period(prev_per)))
             ELSE api.tpl('insight.savings.title', jsonb_build_object('pct', round(v_rate * 100), 'month', api.fmt_period(prev_per))) END,
        api.tpl(CASE WHEN v_rate > v_avg THEN 'insight.savings.up' ELSE 'insight.savings.down' END,
          jsonb_build_object('diff', round(abs(v_rate - v_avg) * 100), 'avg', round(v_avg * 100))),
        '/reports', 'insight:savings:' || prev_per);
      IF n IS NOT NULL THEN res := res || n; END IF;
    END IF;
  END IF;

  -- Net worth passed a round number for the first time (needs history from before the last two days)
  SELECT max(total_eur) INTO best FROM net_worth_snapshots WHERE as_of < p_today - 1;
  IF best IS NOT NULL THEN
    nw := (api.net_worth_now() ->> 'total_eur')::numeric;
    SELECT max(x) INTO mile FROM unnest(ARRAY[10000, 25000, 50000, 75000, 100000, 150000, 200000, 250000, 300000,
      400000, 500000, 750000, 1000000, 1500000, 2000000, 3000000, 5000000, 10000000]::numeric[]) x
    WHERE x <= nw AND x > best;
    IF mile IS NOT NULL THEN
      n := api.notify('insight', api.tpl('insight.networth.title', jsonb_build_object('amount', api.fmt_money(mile))),
        api.tpl('insight.networth.body', jsonb_build_object('amount', api.fmt_money(round(nw, 2)))),
        '/', 'insight:networth:' || mile);
      IF n IS NOT NULL THEN res := res || n; END IF;
    END IF;
  END IF;

  -- Bank fees and commissions last month (the seeded fees category)
  IF prev_complete AND dom >= 3 THEN
    SELECT coalesce(sum(flow_eur) FILTER (WHERE booked_at >= prev_start), 0), coalesce(sum(flow_eur), 0)
    INTO fees, fees_year
    FROM api.v_transactions
    WHERE flow = 'expense' AND NOT is_pending AND category_name = 'Такси и комисионни'
      AND booked_at >= (m_start - interval '12 months')::date AND booked_at < m_start;
    IF fees >= 5 THEN
      n := api.notify('insight', api.tpl('insight.fees.title', jsonb_build_object('amount', api.fmt_money(round(fees, 2)), 'month', api.fmt_period(prev_per))),
        api.tpl('insight.fees.body', jsonb_build_object('year', api.fmt_money(round(fees_year, 2)))),
        '/accounts', 'insight:fees:' || prev_per);
      IF n IS NOT NULL THEN res := res || n; END IF;
    END IF;
  END IF;

  RETURN res;
END $$;

-- ===========================================================================
-- Scheduled jobs (server/jobs.ts)
-- ===========================================================================
-- Prices are shared and run without a user. Every other job runs per user: it goes through the users
-- itself (snapshots, subscriptions, alerts), or the caller passes user_id where the AI works per user
-- (categories, monthly report).

-- Finance users for the jobs that run one user at a time. purpose 'report': monthly report on; 'categorize':
-- has uncategorised transactions.
CREATE OR REPLACE FUNCTION api.job_users(purpose text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE res jsonb := '[]'; u bigint;
BEGIN
  PERFORM api.assert_isolated();
  FOR u IN SELECT id FROM users WHERE role = 'owner' AND (email IS NULL OR email_verified_at IS NOT NULL) ORDER BY id LOOP
    BEGIN
      PERFORM api.as_user(u);
      IF purpose IS NULL
         OR (purpose = 'report' AND coalesce((api.setting('monthly_report_enabled') #>> '{}')::boolean, true))
         OR (purpose = 'categorize' AND EXISTS (SELECT 1 FROM transactions WHERE category_source IS NULL)) THEN
        res := res || jsonb_build_object('user_id', u, 'language', api.lang());
      END IF;
    EXCEPTION
    -- PL/pgSQL's OTHERS doesn't catch query_canceled (statement timeout): named, so one user's timeout skips
    -- only that user (security audit run-2, leads #5 and #6).
    WHEN query_canceled THEN
      RAISE WARNING 'job_users: user % skipped (cancelled): %', u, SQLERRM;
    WHEN OTHERS THEN
      RAISE WARNING 'job_users: user % skipped: %', u, SQLERRM;
    END;
  END LOOP;
  PERFORM api.as_user(NULL);
  RETURN res;
END $$;

-- Assets whose prices the Price Updater refreshes, grouped by source.
-- The price ids to fetch, for shared and private assets alike. SECURITY DEFINER (the owner of this file,
-- not kontomate_app) so it sees every user's private assets past row-level security: it returns only
-- price-feed ids, never who holds what.
-- search_path = pg_catalog, pg_temp (security audit run-2, 26.11.2026): public is never on a definer's path, or an
-- operator or function planted there (e.g. >(numeric, integer)) would run with the owner's rights. Tables and api.*
-- calls are qualified.
CREATE OR REPLACE FUNCTION api.job_price_targets() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    -- Only well-formed ids, shared assets' first. One request carries them all, so each user adds at most 20
    -- private ids and the list stops at 300 (security audit run-2, lead #10: one tenant could grow it to 500
    -- long ids and make CoinGecko refuse the request, leaving everyone without crypto, gold and silver prices).
    'coingecko', coalesce((SELECT jsonb_agg(pid ORDER BY k, pid) FROM (
      SELECT pid, k FROM (
        SELECT pid, min(k) AS k FROM (
          SELECT api.price_id(price_source, symbol, price_symbol) AS pid, 0 AS k
          FROM public.assets WHERE price_source = 'coingecko' AND owner_user_id IS NULL
          UNION ALL
          SELECT pid, 1 FROM (
            SELECT pid, row_number() OVER (PARTITION BY owner_user_id ORDER BY pid) AS n FROM (
              SELECT DISTINCT api.price_id(price_source, symbol, price_symbol) AS pid, owner_user_id
              FROM public.assets WHERE price_source = 'coingecko' AND owner_user_id IS NOT NULL) d) r
          WHERE n <= 20
        ) u WHERE pid ~ '^[a-z0-9][a-z0-9-]{0,59}$' GROUP BY pid
      ) v ORDER BY k, pid LIMIT 300) y), '[]'),
    'twelvedata', coalesce((SELECT jsonb_agg(pid) FROM (
      SELECT pid FROM (SELECT price_symbol AS pid, bool_or(owner_user_id IS NULL) AS shared
        FROM public.assets WHERE price_source = 'twelvedata' AND price_symbol IS NOT NULL GROUP BY 1) x
      WHERE pid ~ '^[A-Za-z0-9][A-Za-z0-9.:/-]{0,19}$' ORDER BY shared DESC, pid LIMIT 500) y), '[]'),
    'metals', coalesce((SELECT jsonb_agg(DISTINCT price_symbol) FROM public.assets WHERE price_source = 'metals' AND price_symbol IN ('XAU', 'XAG')), '[]')
  )
$$;

-- { fx: {USD: 1.08, ...} (per EUR), prices: [{source, price_symbol, price, currency, change_24h_pct?}] }
-- Metals (source 'metals', XAU/XAG) arrive per troy ounce in any currency and are stored per gram in EUR.
-- The Price Updater sends PAX Gold / Kinesis Silver from CoinGecko (1 coin = 1 troy oz) in EUR.
-- SECURITY DEFINER like job_price_targets: a fetched price also lands on the private assets with that price id.
-- Same pinned search_path (pg_catalog, pg_temp) and qualified tables; numeric literals are typed as well.
CREATE OR REPLACE FUNCTION api.job_store_prices(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE r jsonb; a public.assets; pr numeric; cur text; n int := 0; k text; v jsonb;
BEGIN
  IF jsonb_typeof(p->'fx') = 'object' THEN
    FOR k, v IN SELECT * FROM jsonb_each(p->'fx') LOOP
      -- not the euro itself, nor the lev: api.to_eur knows its rate
      IF k ~ '^[A-Z]{3}$' AND k NOT IN ('EUR', 'BGN') AND (v #>> '{}')::numeric > 0::numeric THEN
        INSERT INTO public.fx_rates (currency, per_eur, updated_at) VALUES (k, (v #>> '{}')::numeric, now())
        ON CONFLICT (currency) DO UPDATE SET per_eur = EXCLUDED.per_eur, updated_at = now();
      END IF;
    END LOOP;
    -- Stablecoins follow the dollar.
    INSERT INTO public.fx_rates (currency, per_eur, updated_at)
    SELECT s, f.per_eur, now() FROM public.fx_rates f, unnest(ARRAY['USDT', 'USDC', 'FDUSD']) s WHERE f.currency = 'USD'
    ON CONFLICT (currency) DO UPDATE SET per_eur = EXCLUDED.per_eur, updated_at = now();
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p->'prices', '[]')) LOOP
    FOR a IN SELECT * FROM public.assets WHERE price_source = r->>'source' AND api.price_id(price_source, symbol, price_symbol) = r->>'price_symbol' LOOP
      pr := (r->>'price')::numeric;
      cur := upper(coalesce(r->>'currency', 'EUR'));
      IF a.price_source = 'metals' THEN
        pr := api.to_eur(pr, cur) / 31.1034768::numeric;  -- per troy ounce → per gram, in EUR
        cur := 'EUR';
      END IF;
      CONTINUE WHEN pr IS NULL OR pr <= 0::numeric;
      PERFORM api.store_price(a.id, round(pr, 8), cur, nullif(r->>'change_24h_pct', '')::numeric, a.price_source);
      n := n + 1;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'prices', n);
END $$;

DROP FUNCTION IF EXISTS api.job_retention();

CREATE OR REPLACE FUNCTION api.job_net_worth_snapshot() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE nw jsonb; u bigint; n int := 0;
BEGIN
  PERFORM api.assert_isolated();
  FOR u IN SELECT id FROM users WHERE role = 'owner' AND (email IS NULL OR email_verified_at IS NOT NULL) ORDER BY id LOOP
    BEGIN
      PERFORM api.as_user(u);
      nw := api.net_worth_now();
      INSERT INTO net_worth_snapshots (as_of, total_eur, cash_eur, investments_eur, by_class, by_platform)
      VALUES (current_date, (nw->>'total_eur')::numeric, (nw->>'cash_eur')::numeric, (nw->>'investments_eur')::numeric, nw->'by_class', nw->'by_platform')
      ON CONFLICT (user_id, as_of) DO UPDATE SET total_eur = EXCLUDED.total_eur, cash_eur = EXCLUDED.cash_eur,
        investments_eur = EXCLUDED.investments_eur, by_class = EXCLUDED.by_class, by_platform = EXCLUDED.by_platform, created_at = now();
      n := n + 1;
    EXCEPTION
    -- PL/pgSQL's OTHERS doesn't catch query_canceled (statement timeout): named, so one user's timeout skips
    -- only that user (security audit run-2, leads #5 and #6).
    WHEN query_canceled THEN
      RAISE WARNING 'job_net_worth_snapshot: user % skipped (cancelled): %', u, SQLERRM;
    WHEN OTHERS THEN
      RAISE WARNING 'job_net_worth_snapshot: user % skipped: %', u, SQLERRM;
    END;
  END LOOP;
  PERFORM api.as_user(NULL);
  RETURN jsonb_build_object('ok', true, 'users', n);
END $$;

-- The user's recurring charges. New ones: at least 3 charges in 3 different months, each 20 to 40 days after the one
-- before, of a stable amount. A known one stays, unless most of its charges come closer together than that: a statement
-- that is missing or one charge too many is no reason to drop it. Whether it has ended: api.v_subscriptions.
CREATE OR REPLACE FUNCTION api.refresh_subscriptions() RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  v_n int;
  -- 0.1.2 went by the average distance, so fuel stops 2 and 57 days apart looked monthly: its rows (still without a kind)
  -- are checked once from their first charge on
  old_keys text[] := ARRAY(SELECT merchant_key FROM detected_subscriptions WHERE kind IS NULL);
  d_from date := least(current_date - 200, (SELECT min(first_seen) FROM detected_subscriptions WHERE kind IS NULL));
BEGIN
  -- Price change (bills, 26.11.2026): the last two charges agree on an amount that differs from the
  -- usual one before them (at least 2% and 0.50). One odd charge is never enough. A bill that changed
  -- price stays detected although the change widens the spread of its amounts.
  WITH tx AS (
    SELECT x.*, row_number() OVER w AS rn, x.booked_at - lead(x.booked_at) OVER w AS gap
    FROM (SELECT t.id, t.account_id, t.booked_at, t.amount, t.currency, t.category_id,
            coalesce(nullif(t.counterparty, ''), t.description) AS who, api.merchant_key(t.counterparty, t.description) AS mk
          FROM api.v_transactions t
          WHERE t.amount < 0 AND t.booked_at >= d_from AND NOT t.is_pending AND t.flow <> 'transfer') x
    WHERE x.mk <> '' AND (x.booked_at >= current_date - 200 OR x.mk = ANY (old_keys))  -- one letter is a name too: A1, O2
    WINDOW w AS (PARTITION BY x.mk ORDER BY x.booked_at DESC, x.id DESC)
  ), g AS (
    SELECT mk, count(*) AS cnt, avg(-amount) AS avg_amt, stddev_pop(-amount) AS sd,
      min(booked_at) AS first_seen, max(booked_at) AS last_seen, max(currency) AS cur,
      count(DISTINCT date_trunc('month', booked_at)) AS months,
      count(gap) AS gaps, count(*) FILTER (WHERE gap < 20) AS short, count(*) FILTER (WHERE gap > 40) AS long,
      avg(gap) FILTER (WHERE gap BETWEEN 20 AND 40) AS usual_gap,
      max(who) AS display, max(id) FILTER (WHERE rn = 1) AS last_id, max(account_id) FILTER (WHERE rn = 1) AS account_id,
      (array_agg(category_id ORDER BY rn) FILTER (WHERE category_id IS NOT NULL))[1] AS category_id,
      max(-amount) FILTER (WHERE rn = 1) AS last1, max(-amount) FILTER (WHERE rn = 2) AS last2,
      max(booked_at) FILTER (WHERE rn = 2) AS last2_at,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY -amount) FILTER (WHERE rn > 2) AS earlier,
      stddev_pop(-amount) FILTER (WHERE rn > 2) AS earlier_sd
    FROM tx GROUP BY mk
  ), c AS (
    SELECT g.*, (cnt >= 4 AND abs(last1 - last2) <= 0.01 * last1 + 0.01
      AND coalesce(earlier_sd, 0) <= earlier * 0.15
      AND abs(last1 - earlier) >= greatest(0.5, 0.02 * earlier)) AS changed,
      s.id IS NOT NULL AS known,
      api.recurring_kind(g.mk, cat.name, cat.icon, coalesce((SELECT kind FROM property_costs WHERE transaction_id = g.last_id),
        (SELECT kind FROM vehicle_costs WHERE transaction_id = g.last_id))) AS kind
    FROM g
    LEFT JOIN detected_subscriptions s ON s.merchant_key = g.mk
    LEFT JOIN categories cat ON cat.id = g.category_id
    WHERE g.cnt >= 3 OR s.id IS NOT NULL
  ), q AS MATERIALIZED (
    SELECT * FROM c
    WHERE kind IS NOT NULL AND CASE WHEN known THEN short * 2 < greatest(gaps, 1)
      ELSE cnt >= 3 AND months >= 3 AND short + long = 0 AND (coalesce(sd, 0) <= avg_amt * 0.15 OR changed) END
  ), gone AS (
    -- no longer one, or its last payment isn't there any more (a file undone, a transaction deleted)
    DELETE FROM detected_subscriptions s
    WHERE s.status = 'active' AND NOT EXISTS (SELECT 1 FROM q WHERE q.mk = s.merchant_key)
      AND (EXISTS (SELECT 1 FROM g WHERE g.mk = s.merchant_key)
        OR NOT EXISTS (SELECT 1 FROM transactions t WHERE t.booked_at = s.last_seen AND t.amount < 0
                       AND api.merchant_key(t.counterparty, t.description) = s.merchant_key))
  )
  INSERT INTO detected_subscriptions AS s (merchant_key, display_name, kind, account_id, avg_amount, currency, charges, first_seen, last_seen,
    next_expected, last_amount, prev_amount, price_changed_at, updated_at)
  SELECT mk, left(display, 120), kind, account_id, round(avg_amt, 2), cur, cnt, first_seen, last_seen, last_seen + round(coalesce(usual_gap, 30))::int,
    round(last1, 2), CASE WHEN changed THEN round(earlier::numeric, 2) END, CASE WHEN changed THEN last2_at END, now()
  FROM q
  ON CONFLICT (user_id, merchant_key) DO UPDATE SET kind = EXCLUDED.kind, account_id = EXCLUDED.account_id,
    avg_amount = EXCLUDED.avg_amount, last_amount = EXCLUDED.last_amount, last_seen = EXCLUDED.last_seen,
    -- without a new charge the date stays (one alert for one missing payment) and older charges still count
    next_expected = CASE WHEN EXCLUDED.last_seen = s.last_seen THEN s.next_expected ELSE EXCLUDED.next_expected END,
    charges = CASE WHEN EXCLUDED.last_seen = s.last_seen THEN greatest(EXCLUDED.charges, s.charges) ELSE EXCLUDED.charges END,
    -- a change found once stays (later charges at the new price make it the usual amount)
    prev_amount = coalesce(EXCLUDED.prev_amount, s.prev_amount),
    price_changed_at = coalesce(EXCLUDED.price_changed_at, s.price_changed_at),
    updated_at = now()
  WHERE (s.kind, s.account_id, s.avg_amount, s.last_amount, s.last_seen) IS DISTINCT FROM
      (EXCLUDED.kind, EXCLUDED.account_id, EXCLUDED.avg_amount, EXCLUDED.last_amount, EXCLUDED.last_seen)
    OR EXCLUDED.charges > s.charges OR EXCLUDED.price_changed_at IS DISTINCT FROM coalesce(s.price_changed_at, EXCLUDED.price_changed_at);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  -- one the owner hid and that wouldn't be found today: kept as it is, not checked again
  UPDATE detected_subscriptions SET kind = 'subscription' WHERE kind IS NULL;
  RETURN v_n;
END $$;

CREATE OR REPLACE FUNCTION api.job_detect_subscriptions() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE total int := 0; u bigint;
BEGIN
  PERFORM api.assert_isolated();
  FOR u IN SELECT id FROM users WHERE role = 'owner' AND (email IS NULL OR email_verified_at IS NOT NULL) ORDER BY id LOOP
  BEGIN
  PERFORM api.as_user(u);
  total := total + api.refresh_subscriptions();
  EXCEPTION
    -- PL/pgSQL's OTHERS doesn't catch query_canceled (statement timeout): named, so one user's timeout skips
    -- only that user (security audit run-2, leads #5 and #6).
    WHEN query_canceled THEN
    RAISE WARNING 'job_detect_subscriptions: user % skipped (cancelled): %', u, SQLERRM;
    WHEN OTHERS THEN
    RAISE WARNING 'job_detect_subscriptions: user % skipped: %', u, SQLERRM;
  END;
  END LOOP;
  PERFORM api.as_user(NULL);
  RETURN jsonb_build_object('ok', true, 'upserted', total);
END $$;

-- Uncategorised transactions of one user for the AI categoriser (after the rules ran).
DROP FUNCTION IF EXISTS api.job_uncategorized(int);
CREATE OR REPLACE FUNCTION api.job_uncategorized_run(lim int, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM api.enter(p_user);
  PERFORM api.apply_category_rules(NULL, 5000);
  RETURN jsonb_build_object(
    'categories', (SELECT jsonb_agg(jsonb_build_object('name', name, 'kind', kind) ORDER BY sort_order) FROM categories WHERE NOT is_archived),
    'user_id', p_user,
    -- The user's own name (setting own_names): a transfer to/from it is between own accounts, not to a friend.
    'owner', coalesce(nullif(api.own_names(), '[]'), (SELECT jsonb_agg(name) FROM users WHERE id = p_user)),
    -- Car cost kinds, only while there is a car: the AI also marks car payments with one of them.
    -- Home cost kinds, only while there is a property (rent_income: rent received from a tenant).
    'home_kinds', CASE WHEN api.default_property() IS NOT NULL THEN to_jsonb(ARRAY['rent', 'mortgage', 'electricity', 'water', 'heating', 'gas', 'internet', 'fees', 'tax', 'insurance', 'repair', 'furnishing', 'cleaning', 'other', 'rent_income']) ELSE '[]'::jsonb END,
    'car_kinds', CASE WHEN api.default_vehicle() IS NOT NULL THEN to_jsonb(ARRAY['fuel', 'insurance', 'casco', 'vignette', 'tires', 'service', 'repair', 'inspection', 'tax', 'parking', 'wash', 'fine', 'other']) ELSE '[]'::jsonb END,
    'items', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'amount', amount, 'currency', currency,
        'description', description, 'counterparty', counterparty, 'account', account_name, 'date', booked_at))
      FROM (SELECT * FROM api.v_transactions WHERE category_source IS NULL ORDER BY booked_at DESC
            LIMIT greatest(0, lim)) t), '[]')
  );
END $$;

-- Called once per user (server/ai/categorize.ts, server/ai/report.ts). One user's failure or timeout returns nothing for that user and the others go on (security
-- audit run-2, lead #6).
CREATE OR REPLACE FUNCTION api.job_uncategorized(lim int, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM api.enter(p_user); -- an admin or unknown user is refused (no_user), never skipped quietly
  RETURN api.job_uncategorized_guarded(lim, p_user);
END $$;

CREATE OR REPLACE FUNCTION api.job_uncategorized_guarded(lim int, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  RETURN api.job_uncategorized_run(lim, p_user);
EXCEPTION
  WHEN query_canceled THEN
    RAISE WARNING 'job_uncategorized: user % skipped (cancelled): %', p_user, SQLERRM;
    RETURN jsonb_build_object('user_id', p_user, 'items', '[]'::jsonb);
  WHEN OTHERS THEN
    RAISE WARNING 'job_uncategorized: user % skipped: %', p_user, SQLERRM;
    RETURN jsonb_build_object('user_id', p_user, 'items', '[]'::jsonb);
END $$;

-- [{id, category, car?, home?}] from the AI (category by name; unknown names are skipped; car / home = a car or home cost kind).
DROP FUNCTION IF EXISTS api.job_set_categories(jsonb);
CREATE OR REPLACE FUNCTION api.job_set_categories(p jsonb, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM api.enter(p_user);
  UPDATE transactions t SET category_id = c.id, category_source = 'ai'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p) = 'array' THEN p ELSE coalesce(p->'items', '[]') END) x
  JOIN categories c ON lower(c.name) = lower(btrim(x->>'category')) AND NOT c.is_archived
  WHERE x->>'id' ~ '^[0-9]{1,18}$' AND t.id = (x->>'id')::bigint AND t.category_source IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'updated', n,
    'car_costs', api.link_car_costs(CASE WHEN jsonb_typeof(p) = 'array' THEN p ELSE coalesce(p->'items', '[]') END),
    'home_costs', api.link_property_costs(CASE WHEN jsonb_typeof(p) = 'array' THEN p ELSE coalesce(p->'items', '[]') END));
END $$;

-- Categorise at import (27.11.2026): server/ai/categorize.ts (/api/categorize right after an import, and the
-- hourly job) saves the AI's categories and asks how many of the user's rows are still waiting, within this month's
-- quota, so the app knows whether to call again. → job_set_categories' answer plus { remaining }.
CREATE OR REPLACE FUNCTION api.job_categorize_save(p jsonb, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r jsonb; waiting int;
BEGIN
  r := api.job_set_categories(p, p_user);
  SELECT count(*) INTO waiting FROM transactions WHERE category_source IS NULL;
  RETURN r || jsonb_build_object('remaining', waiting);
END $$;

-- Evaluate every user's alerts and reminders; returns only NEW notifications (dedupe_key, with their
-- user_id), ready to deliver.
CREATE OR REPLACE FUNCTION api.job_alerts() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE res jsonb := '[]'; u bigint;
BEGIN
  PERFORM api.assert_isolated();
  FOR u IN SELECT id FROM users WHERE role = 'owner' AND (email IS NULL OR email_verified_at IS NOT NULL) ORDER BY id LOOP
    BEGIN
      PERFORM api.as_user(u);
      res := res || api.alerts_now();
    EXCEPTION
    -- PL/pgSQL's OTHERS doesn't catch query_canceled (statement timeout): named, so one user's timeout skips
    -- only that user (security audit run-2, leads #5 and #6).
    WHEN query_canceled THEN
      RAISE WARNING 'job_alerts: user % skipped (cancelled): %', u, SQLERRM;
    WHEN OTHERS THEN
      RAISE WARNING 'job_alerts: user % skipped: %', u, SQLERRM;
    END;
  END LOOP;
  PERFORM api.as_user(NULL);
  RETURN res;
END $$;

-- The current user's alerts and reminders.
CREATE OR REPLACE FUNCTION api.alerts_now() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  res jsonb := '[]';
  n jsonb;
  r record;
  per text := api.current_period();
  m_start date := date_trunc('month', current_date)::date;
  spent numeric; budget numeric; tot jsonb;
BEGIN
  -- Price alerts
  FOR r IN
    SELECT ar.*, a.symbol, a.name AS asset_name, a.unit, pl.price, pl.currency, pl.change_24h_pct
    FROM alert_rules ar JOIN assets a ON a.id = ar.asset_id JOIN prices_latest pl ON pl.asset_id = ar.asset_id
    WHERE ar.is_active AND ar.kind IN ('price_above', 'price_below', 'price_change_pct')
      AND (ar.last_triggered_at IS NULL OR ar.last_triggered_at < now() - make_interval(hours => ar.cooldown_hours))
      AND ((ar.kind = 'price_above' AND pl.price >= ar.threshold)
        OR (ar.kind = 'price_below' AND pl.price <= ar.threshold)
        OR (ar.kind = 'price_change_pct' AND abs(coalesce(pl.change_24h_pct, 0)) >= ar.threshold))
  LOOP
    n := api.notify('price_alert',
      CASE r.kind
        WHEN 'price_above' THEN api.tpl('price.above', jsonb_build_object('symbol', r.symbol, 'price', api.fmt_money(r.threshold, r.currency)))
        WHEN 'price_below' THEN api.tpl('price.below', jsonb_build_object('symbol', r.symbol, 'price', api.fmt_money(r.threshold, r.currency)))
        ELSE api.tpl('price.move', jsonb_build_object('symbol', r.symbol, 'pct', api.fmt_num(r.change_24h_pct)))
      END,
      api.tpl('price.body', jsonb_build_object('asset', api.seed_name(r.asset_name),
        'price', api.fmt_money(r.price, r.currency) || CASE WHEN r.unit = 'g' THEN api.tpl('price.perGram') ELSE '' END,
        'change', coalesce(api.tpl('price.change', jsonb_build_object('pct', api.fmt_num(r.change_24h_pct))), ''))),
      '/markets', 'price:' || r.id || ':' || to_char(now(), 'YYYY-MM-DD HH24'));
    UPDATE alert_rules SET last_triggered_at = now() WHERE id = r.id;
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Budget: one category, or with category_id NULL all the limits together (against what was spent in their categories)
  FOR r IN SELECT ar.*, c.name AS category_name FROM alert_rules ar LEFT JOIN categories c ON c.id = ar.category_id
           WHERE ar.is_active AND ar.kind = 'budget_exceeded' LOOP
    IF r.category_id IS NULL THEN
      tot := api.budget_totals(m_start, (m_start + interval '1 month')::date);
      spent := (tot->>'limited_spent_eur')::numeric;
      budget := (tot->>'budget_eur')::numeric;
    ELSE
      SELECT monthly_budget INTO budget FROM categories WHERE id = r.category_id AND kind = 'expense' AND NOT is_archived;
      SELECT coalesce(sum(t.flow_eur), 0) INTO spent FROM api.v_transactions t
      WHERE t.category_id = r.category_id AND t.flow = 'expense' AND NOT t.is_pending
        AND t.booked_at >= m_start AND t.booked_at < (m_start + interval '1 month')::date;
    END IF;
    IF budget > 0 AND spent >= budget * r.threshold / 100 THEN
      n := api.notify('budget',
        CASE WHEN r.category_id IS NULL THEN api.tpl('budget.whole')
             ELSE api.tpl('budget.category', jsonb_build_object('category', api.seed_name(r.category_name))) END,
        api.tpl(CASE WHEN r.category_id IS NULL THEN 'budget.bodyWhole' ELSE 'budget.body' END, jsonb_build_object('spent', api.fmt_money(spent), 'budget', api.fmt_money(budget), 'pct', round(spent / budget * 100))),
        '/budget', 'budget:' || r.id || ':' || per);
      IF n IS NOT NULL THEN res := res || n; END IF;
    END IF;
  END LOOP;

  -- Large single expense (new transactions in the last 3 days)
  FOR r IN
    SELECT t.*, ar.id AS rule_id, ar.threshold FROM alert_rules ar
    JOIN api.v_transactions t ON t.flow = 'expense' AND t.flow_eur >= ar.threshold AND t.created_at >= now() - interval '3 days'
      AND t.booked_at >= current_date - 7
    WHERE ar.is_active AND ar.kind = 'large_expense'
  LOOP
    n := api.notify('large_expense', api.tpl('large.title', jsonb_build_object('amount', api.fmt_money(-r.amount, r.currency))),
      api.tpl('large.body', jsonb_build_object('who', coalesce(nullif(r.counterparty, ''), r.description, api.tpl('noDescription')),
        'account', api.seed_name(r.account_name), 'date', api.fmt_date(r.booked_at))),
      '/accounts', 'large:' || r.id);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Low balance
  FOR r IN
    SELECT ar.*, a.name AS account_name, b.amount, b.currency FROM alert_rules ar
    JOIN accounts a ON a.id = ar.account_id JOIN api.v_balances b ON b.account_id = ar.account_id
    WHERE ar.is_active AND ar.kind = 'low_balance' AND b.amount < ar.threshold
  LOOP
    n := api.notify('low_balance', api.tpl('low.title', jsonb_build_object('account', api.seed_name(r.account_name))),
      api.tpl('low.body', jsonb_build_object('amount', api.fmt_money(r.amount, r.currency), 'threshold', api.fmt_money(r.threshold, r.currency))),
      '/accounts', 'low:' || r.id || ':' || current_date);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Recurring investment reminders until the month is marked done: one a month from remind_days_before before
  -- the day, or with remind_countdown one each 3, 2 and 1 days before and on the day (each its own key, so each
  -- comes once), plus one "overdue" after the day.
  FOR r IN
    SELECT * FROM (
      SELECT ri.*, make_date(extract(year FROM current_date)::int, extract(month FROM current_date)::int, ri.day_of_month) AS due,
        api.recurring_amount(ri) AS est, a.unit AS asset_unit
      FROM recurring_investments ri LEFT JOIN assets a ON a.id = ri.asset_id
      WHERE ri.is_active
        AND NOT EXISTS (SELECT 1 FROM recurring_investment_log l WHERE l.recurring_investment_id = ri.id AND l.period = per)) x
    WHERE CASE WHEN x.remind_countdown THEN x.due - current_date <= 3 ELSE current_date >= x.due - x.remind_days_before END
  LOOP
    n := api.notify('recurring', api.tpl('recurring.title', jsonb_build_object('name', r.name)),
      api.tpl(CASE WHEN r.due = current_date THEN 'recurring.today' WHEN r.due < current_date THEN 'recurring.overdue' ELSE 'recurring.due' END,
        jsonb_build_object('amount', api.recurring_label(r.quantity, r.asset_unit, r.est, r.currency), 'platform', r.platform, 'date', api.fmt_date(r.due, false))),
      '/recurring', 'recurring:' || r.id || ':' || per
        || CASE WHEN r.remind_countdown AND r.due >= current_date THEN ':' || (r.due - current_date) ELSE '' END);
    IF n IS NOT NULL THEN
      UPDATE recurring_investments SET last_reminded_period = per WHERE id = r.id;
      res := res || n;
    END IF;
  END LOOP;

  -- Car reminders (insurance, vignette, inspection, service…), from remind_days_before before the date
  FOR r IN
    SELECT vr.*, v.name AS car, v.currency AS car_currency FROM vehicle_reminders vr JOIN vehicles v ON v.id = vr.vehicle_id
    WHERE vr.is_active AND v.is_active AND current_date >= vr.due_date - vr.remind_days_before
  LOOP
    n := api.notify('vehicle', api.tpl('vehicle.title', jsonb_build_object('car', r.car, 'item', coalesce(r.title, api.tpl('vehicle.kind.' || r.kind, '{}'::jsonb)))),
      api.tpl(CASE WHEN r.due_date = current_date THEN 'vehicle.today' WHEN r.due_date < current_date THEN 'vehicle.overdue' ELSE 'vehicle.due' END,
        jsonb_build_object('date', api.fmt_date(r.due_date, false),
          'amount', CASE WHEN r.amount IS NULL THEN '' ELSE ' (' || api.fmt_money(r.amount, r.car_currency) || ')' END)),
      '/car', 'vehicle:' || r.id || ':' || r.due_date);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Property reminders (building tax and garbage fee, insurance, rent…)
  FOR r IN
    SELECT pr.*, x.name AS home, x.currency AS home_currency FROM property_reminders pr JOIN properties x ON x.id = pr.property_id
    WHERE pr.is_active AND x.is_active AND current_date >= pr.due_date - pr.remind_days_before
  LOOP
    n := api.notify('property', api.tpl('vehicle.title', jsonb_build_object('car', r.home, 'item', coalesce(r.title, api.tpl('property.kind.' || r.kind, '{}'::jsonb)))),
      api.tpl(CASE WHEN r.due_date = current_date THEN 'vehicle.today' WHEN r.due_date < current_date THEN 'vehicle.overdue' ELSE 'vehicle.due' END,
        jsonb_build_object('date', api.fmt_date(r.due_date, false),
          'amount', CASE WHEN r.amount IS NULL THEN '' ELSE ' (' || api.fmt_money(r.amount, r.home_currency) || ')' END)),
      '/property', 'property:' || r.id || ':' || r.due_date);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Platform sync errors
  FOR r IN SELECT * FROM connections WHERE status IN ('error', 'expired') LOOP
    n := api.notify('sync_error',
      api.tpl(CASE WHEN r.status = 'expired' THEN 'sync.expired' ELSE 'sync.error' END, jsonb_build_object('name', api.seed_name(r.name))),
      coalesce(api.error_text(r.last_error), api.tpl('sync.check')), '/connections', 'sync:' || r.id || ':' || r.status || ':' || current_date);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Bills: a new price (the last two charges), and a charge that didn't come although later days are in the data
  PERFORM api.refresh_subscriptions();
  FOR r IN SELECT * FROM api.v_subscriptions WHERE status = 'active' AND prev_amount IS NOT NULL AND last_amount IS NOT NULL
           AND price_changed_at >= current_date - 45 LOOP
    n := api.notify('bill', api.tpl('bill.price.title', jsonb_build_object('name', r.display_name,
        'old', api.fmt_money(r.prev_amount, r.currency), 'new', api.fmt_money(r.last_amount, r.currency))),
      api.tpl(CASE WHEN r.last_amount > r.prev_amount THEN 'bill.price.more' ELSE 'bill.price.less' END,
        jsonb_build_object('amount', api.fmt_money(abs(r.last_amount - r.prev_amount) * 12, r.currency))),
      '/subscriptions', 'bill_price:' || r.id || ':' || r.price_changed_at);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;
  FOR r IN SELECT * FROM api.v_subscriptions WHERE state = 'missed' AND next_expected >= current_date - 40 LOOP
    n := api.notify('bill', api.tpl('bill.missed.title', jsonb_build_object('name', r.display_name)),
      api.tpl('bill.missed.body', jsonb_build_object('date', api.fmt_date(r.next_expected, false),
        'amount', api.fmt_money(r.amount, r.currency))),
      '/subscriptions', 'bill_missed:' || r.id || ':' || r.next_expected);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END LOOP;

  -- Possible transfers between own accounts: again whenever a newer pair turns up
  SELECT * INTO r FROM api.transfers_waiting();
  IF r.cnt > 0 THEN
    n := api.notify('transfer', api.tpl('transfer.title', jsonb_build_object('count', r.cnt)), api.tpl('transfer.body'),
      '/accounts', 'transfers:' || r.newest);
    IF n IS NOT NULL THEN res := res || n; END IF;
  END IF;

  -- No statement for last month yet (imported accounts that had one the month before), from the 5th
  IF extract(day FROM current_date) >= 5 THEN
    FOR r IN
      WITH m AS (SELECT * FROM api.coverage_months(2))
      SELECT a.id, a.name FROM m JOIN accounts a ON a.id = m.account_id JOIN connections c ON c.id = a.connection_id
      WHERE c.provider = 'import' AND m.period = (m_start - interval '1 month')::date AND NOT m.covered
        AND EXISTS (SELECT 1 FROM m m2 WHERE m2.account_id = m.account_id AND m2.period = (m_start - interval '2 months')::date AND m2.covered)
    LOOP
      n := api.notify('coverage', api.tpl('coverage.title', jsonb_build_object('account', api.seed_name(r.name),
          'month', api.fmt_period(to_char(m_start - interval '1 month', 'YYYY-MM')))),
        api.tpl('coverage.body', jsonb_build_object('month', api.fmt_period(to_char(m_start - interval '1 month', 'YYYY-MM')))),
        '/import?kind=transactions', 'coverage:' || r.id || ':' || to_char(m_start - interval '1 month', 'YYYY-MM'));
      IF n IS NOT NULL THEN res := res || n; END IF;
    END LOOP;
  END IF;

  res := res || api.insights_now();
  RETURN res;
END $$;

-- Numbers for one user's monthly AI report (period = 'YYYY-MM', default: last month).
DROP FUNCTION IF EXISTS api.job_monthly_stats(text);
CREATE OR REPLACE FUNCTION api.job_monthly_stats_run(p_period text, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  m_start date;
  m_end date;
  nw_start numeric; nw_end numeric;
  tot jsonb;
BEGIN
  PERFORM api.enter(p_user);
  IF p_period IS NULL OR p_period = '' THEN
    m_start := (date_trunc('month', current_date) - interval '1 month')::date;
  ELSE
    m_start := api.month_start(p_period);
  END IF;
  m_end := (m_start + interval '1 month')::date;
  -- Only from snapshots near the first and the last day (the app isn't opened every day)
  SELECT total_eur INTO nw_start FROM net_worth_snapshots WHERE as_of BETWEEN m_start - 10 AND m_start ORDER BY as_of DESC LIMIT 1;
  SELECT total_eur INTO nw_end FROM net_worth_snapshots WHERE as_of >= least(m_end, current_date) - 10 AND as_of < m_end ORDER BY as_of DESC LIMIT 1;
  tot := api.budget_totals(m_start, m_end);
  RETURN jsonb_build_object(
    'user_id', p_user,
    'language', api.lang(),
    'period', to_char(m_start, 'YYYY-MM'),
    'has_data', EXISTS (SELECT 1 FROM transactions WHERE booked_at >= m_start AND booked_at < m_end)
      OR EXISTS (SELECT 1 FROM investment_income WHERE paid_at >= m_start AND paid_at < m_end)
      OR EXISTS (SELECT 1 FROM recurring_investment_log WHERE period = to_char(m_start, 'YYYY-MM')),
    'cashflow', api.cashflow(m_start, m_end),
    'previous_cashflow', api.cashflow((m_start - interval '1 month')::date, m_start),
    'budget', tot - ARRAY['income_eur', 'expenses_eur', 'unvalued'],
    'unvalued', tot->'unvalued',
    'net_worth_start_eur', nw_start, 'net_worth_end_eur', nw_end,
    'by_category', (api.f_budget__month(jsonb_build_object('month', to_char(m_start, 'YYYY-MM')))->'categories'),
    'top_merchants', coalesce((SELECT jsonb_agg(jsonb_build_object('name', nm, 'spent_eur', s) ORDER BY s DESC) FROM (
      SELECT coalesce(nullif(counterparty, ''), left(description, 60)) nm, round(sum(flow_eur), 2) s
      FROM api.v_transactions WHERE flow = 'expense' AND NOT is_pending AND booked_at >= m_start AND booked_at < m_end
      GROUP BY 1 HAVING sum(flow_eur) > 0 ORDER BY 2 DESC LIMIT 8) x), '[]'),
    'invested', coalesce((SELECT jsonb_agg(jsonb_build_object('name', ri.name, 'amount', l.amount, 'currency', ri.currency))
      FROM recurring_investment_log l JOIN recurring_investments ri ON ri.id = l.recurring_investment_id
      WHERE l.period = to_char(m_start, 'YYYY-MM')), '[]'),
    'missed_investments', coalesce((SELECT jsonb_agg(ri.name) FROM recurring_investments ri WHERE ri.is_active
      AND ri.created_at < m_end AND NOT EXISTS (SELECT 1 FROM recurring_investment_log l WHERE l.recurring_investment_id = ri.id AND l.period = to_char(m_start, 'YYYY-MM'))), '[]'),
    'investment_income_eur', (SELECT round(coalesce(sum(api.to_eur(amount, currency)), 0), 2) FROM investment_income WHERE paid_at >= m_start AND paid_at < m_end),
    'portfolio', api.net_worth_now(),
    'plan', api.f_plan__summary('{}')->'totals',
    'goals', api.f_goals__list('{}')->'items'
  );
END $$;

DROP FUNCTION IF EXISTS api.job_save_report(jsonb);
CREATE OR REPLACE FUNCTION api.job_monthly_stats(p_period text, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM api.enter(p_user); -- an admin or unknown user is refused (no_user), never skipped quietly
  RETURN api.job_monthly_stats_guarded(p_period, p_user);
END $$;

CREATE OR REPLACE FUNCTION api.job_monthly_stats_guarded(p_period text, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  RETURN api.job_monthly_stats_run(p_period, p_user);
EXCEPTION
  WHEN query_canceled THEN
    RAISE WARNING 'job_monthly_stats: user % skipped (cancelled): %', p_user, SQLERRM;
    RETURN NULL;
  WHEN OTHERS THEN
    RAISE WARNING 'job_monthly_stats: user % skipped: %', p_user, SQLERRM;
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION api.job_save_report(p jsonb, p_user bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE per text := api.req_text(p, 'period', 7);
BEGIN
  PERFORM api.enter(p_user);
  INSERT INTO monthly_reports (period, content, stats) VALUES (per, api.req_text(p, 'content', 20000), coalesce(p->'stats', '{}'))
  ON CONFLICT (user_id, period) DO UPDATE SET content = EXCLUDED.content, stats = EXCLUDED.stats, created_at = now();
  RETURN coalesce(api.notify('report', api.tpl('report.title', jsonb_build_object('period', api.fmt_period(per))), api.tpl('report.body'),
    '/reports?period=' || per, 'report:' || per), '{}'::jsonb);
END $$;

-- Save one chat turn of a user (assistant workflow).
DROP FUNCTION IF EXISTS api.chat_save(text, text, jsonb, text);
CREATE OR REPLACE FUNCTION api.chat_save(p_role text, p_content text, p_attachments jsonb, p_channel text, p_user bigint)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE r bigint;
BEGIN
  PERFORM api.enter(p_user);
  INSERT INTO chat_messages (role, content, attachments, channel) VALUES (p_role, left(p_content, 20000), p_attachments, coalesce(p_channel, 'app'))
  RETURNING id INTO r;
  RETURN r;
END $$;

-- ===========================================================================
-- Leva: Bulgaria has used the euro since 2026
-- ===========================================================================

-- Turns what is stored in leva into euros: up to 0.1.2 every amount stayed in the currency it came in. Money is rounded to
-- cents, the price of one unit to 8 decimals. Payments keep their ids, and with them categories, notes, transfers and
-- files. A balance stays the same to the cent: what rounding each payment adds up to goes into the balance it is
-- counted from. Runs with these files (server/db.ts) and does nothing where nothing is in leva.
CREATE OR REPLACE FUNCTION api.leva_to_euro() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE a accounts; b assets; h holdings; x record; k record; was numeric; mixed boolean; eur bigint;
BEGIN
  UPDATE transactions SET currency = 'BGN' WHERE currency <> 'BGN' AND api.currency_code(currency, '') = 'BGN'; -- "лв." from a file

  -- Back from 0.1.2 (openDb): a statement in leva that was imported there didn't find the payments that are in euros by now.
  IF current_setting('app.went_back', true) = 'on' THEN
    FOR x IN
      SELECT t.account_id, t.import_id, array_agg(t.id ORDER BY t.id) AS ids, jsonb_agg(jsonb_build_object('date', t.booked_at, 'amount', t.amount,
        'currency', t.currency, 'description', t.description, 'counterparty', t.counterparty) ORDER BY t.id) AS rows
      FROM transactions t JOIN accounts c ON c.id = t.account_id
      WHERE t.currency = 'BGN' AND c.currency <> 'BGN' AND t.import_id IS NOT NULL GROUP BY 1, 2
    LOOP
      FOR k IN SELECT x.ids[f.ord] AS id, f.twin FROM unnest(api.match_rows(x.account_id, x.rows)) f JOIN transactions t ON t.id = f.twin
        WHERE NOT f.likely AND t.import_id IS DISTINCT FROM x.import_id
      LOOP
        PERFORM api.hand_over(k.id, k.twin);
        DELETE FROM transactions WHERE id = k.id;
      END LOOP;
    END LOOP;
  END IF;

  -- Amounts in the currency of something else come first: limits, what was paid so far, reminders, proposals nobody answered yet.
  UPDATE alert_rules r SET threshold = api.no_leva(r.threshold, 'BGN', 8) FROM assets s LEFT JOIN prices_latest p ON p.asset_id = s.id
  WHERE s.id = r.asset_id AND r.kind IN ('price_above', 'price_below') AND coalesce(p.currency, s.currency) = 'BGN';
  UPDATE alert_rules r SET threshold = api.no_leva(r.threshold, 'BGN') FROM accounts c WHERE c.id = r.account_id AND r.kind = 'low_balance' AND c.currency = 'BGN';
  UPDATE recurring_investment_log l SET amount = api.no_leva(l.amount, 'BGN') FROM recurring_investments i WHERE i.id = l.recurring_investment_id AND i.currency = 'BGN';
  UPDATE vehicle_reminders r SET amount = api.no_leva(r.amount, 'BGN') FROM vehicles v WHERE v.id = r.vehicle_id AND v.currency = 'BGN';
  UPDATE property_reminders r SET amount = api.no_leva(r.amount, 'BGN') FROM properties v WHERE v.id = r.property_id AND v.currency = 'BGN';
  UPDATE assistant_actions r SET params = r.params - 'currency' || jsonb_build_object(y.k, api.no_leva((r.params->>y.k)::numeric, 'BGN', y.digits))
  FROM (SELECT (i->>'id')::bigint AS id, CASE i->>'method' WHEN 'alerts.upsert' THEN 'threshold' ELSE 'amount' END AS k, CASE i->>'method' WHEN 'alerts.upsert' THEN 8 ELSE 2 END AS digits
    FROM jsonb_array_elements(api.f_assistant__actions('{}')->'items') i WHERE i->>'currency' = 'BGN' AND i->'params'->>'kind' IS DISTINCT FROM 'price_change_pct') y
  WHERE r.id = y.id AND r.params ? y.k;
  -- a cost without a currency is in the one of the position's value (api.v_positions)
  UPDATE holdings i SET cost_currency = 'BGN' FROM api.v_positions p WHERE p.id = i.id AND i.avg_cost IS NOT NULL AND i.cost_currency IS NULL AND p.value_currency = 'BGN';

  FOR a IN SELECT * FROM accounts c WHERE c.currency = 'BGN' OR EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = c.id AND t.currency = 'BGN') LOOP
    was := round(api.no_leva(api.counted_balance(a.id), a.currency), 2);
    mixed := EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = a.id AND t.currency <> a.currency);
    UPDATE transactions SET amount = api.no_leva(amount, 'BGN'), currency = 'EUR',
      bank_values = CASE WHEN bank_values ? 'amount' THEN bank_values || jsonb_build_object('amount', api.no_leva((bank_values->>'amount')::numeric, 'BGN')) ELSE bank_values END
    WHERE account_id = a.id AND currency = 'BGN';
    IF a.currency = 'BGN' THEN
      UPDATE imported_files SET closing_amount = api.no_leva(closing_amount, 'BGN') WHERE account_id = a.id;
      a.name := replace(a.name, '(BGN)', '(EUR)');
      UPDATE accounts c SET currency = 'EUR', anchor_amount = api.no_leva(c.anchor_amount, 'BGN'), low_balance_threshold = api.no_leva(c.low_balance_threshold, 'BGN'),
        -- next to one of the same name that was in euros already
        name = a.name || CASE WHEN EXISTS (SELECT 1 FROM accounts o WHERE o.connection_id = a.connection_id AND o.id <> a.id AND o.kind = a.kind
          AND o.currency = 'EUR' AND lower(o.name) = lower(a.name) AND o.iban IS NOT DISTINCT FROM a.iban) THEN ' 2' ELSE '' END,
        external_id = CASE WHEN a.external_id IN ('cash-bgn', 'card-bgn') AND NOT EXISTS (SELECT 1 FROM accounts o WHERE o.connection_id = a.connection_id
          AND o.external_id = replace(a.external_id, 'bgn', 'eur')) THEN replace(a.external_id, 'bgn', 'eur') ELSE a.external_id END,
        updated_at = now()
      WHERE c.id = a.id;
    END IF;
    SELECT * INTO k FROM api.anchor(a.id);
    IF k.typed THEN
      UPDATE accounts SET anchor_amount = anchor_amount + was - api.counted_balance(a.id) WHERE id = a.id;
    ELSE
      UPDATE imported_files SET closing_amount = closing_amount + was - api.counted_balance(a.id) WHERE account_id = a.id AND closing_seq = k.seq;
    END IF;
    IF mixed THEN -- 0.1.2 added leva and euros up as they were
      PERFORM api.as_user(a.user_id);
      PERFORM api.roll_balance(a.id);
    END IF;
  END LOOP;

  -- Everything that says its currency itself.
  FOR x IN SELECT * FROM (VALUES
      ('balance_snapshots', ARRAY['amount'], 2, 'currency'), ('deleted_transactions', ARRAY['amount'], 2, 'currency'), ('investment_income', ARRAY['amount'], 2, 'currency'),
      ('income_sources', ARRAY['amount'], 2, 'currency'), ('planned_expenses', ARRAY['amount'], 2, 'currency'), ('recurring_investments', ARRAY['amount'], 2, 'currency'),
      ('purchases', ARRAY['total'], 2, 'currency'), ('goals', ARRAY['target_amount', 'manual_current'], 2, 'currency'),
      ('vehicles', ARRAY['monthly_budget'], 2, 'currency'), ('vehicle_costs', ARRAY['amount'], 2, 'currency'),
      ('properties', ARRAY['monthly_budget'], 2, 'currency'), ('property_costs', ARRAY['amount'], 2, 'currency'),
      ('detected_subscriptions', ARRAY['avg_amount', 'last_amount', 'prev_amount'], 2, 'currency'), ('assets', '{}', 2, 'currency'),
      ('prices_latest', ARRAY['price'], 8, 'currency'), ('price_history', ARRAY['close'], 8, 'currency'), ('holdings', ARRAY['avg_cost'], 8, 'cost_currency'),
      ('holdings', ARRAY['provider_price'], 8, 'provider_price_currency'), ('holdings', ARRAY['provider_value'], 2, 'provider_value_currency')
    ) AS v(tbl, amounts, digits, cur)
  LOOP
    EXECUTE format('UPDATE %1$I SET %2$s %3$I = ''EUR'' WHERE %3$I = ''BGN''', x.tbl,
      (SELECT string_agg(format('%1$I = api.no_leva(%1$I, ''BGN'', %2$s), ', c, x.digits), '') FROM unnest(x.amounts) c), x.cur);
  END LOOP;

  -- Cash in leva is an asset counted in leva: as many euros, each with its price and cost.
  FOR b IN SELECT * FROM assets WHERE asset_class = 'cash' AND symbol = 'BGN' LOOP
    UPDATE holdings SET quantity = api.no_leva(quantity, 'BGN'), avg_cost = avg_cost * api.leva_per_euro(), provider_price = provider_price * api.leva_per_euro() WHERE asset_id = b.id;
    UPDATE purchases SET quantity = api.no_leva(quantity, 'BGN', 8) WHERE asset_id = b.id;
    UPDATE recurring_investment_log l SET quantity = api.no_leva(l.quantity, 'BGN', 8) FROM recurring_investments i WHERE i.id = l.recurring_investment_id AND i.asset_id = b.id;
    UPDATE recurring_investments SET quantity = api.no_leva(quantity, 'BGN', 8) WHERE asset_id = b.id;
    UPDATE alert_rules SET threshold = threshold * api.leva_per_euro() WHERE asset_id = b.id AND kind IN ('price_above', 'price_below');
    UPDATE prices_latest SET price = price * api.leva_per_euro() WHERE asset_id = b.id;
    UPDATE price_history SET close = close * api.leva_per_euro() WHERE asset_id = b.id;
    SELECT s.id INTO eur FROM assets s WHERE s.asset_class = 'cash' AND s.symbol = 'EUR' AND s.owner_user_id IS NOT DISTINCT FROM b.owner_user_id;
    IF eur IS NULL THEN
      UPDATE assets SET symbol = 'EUR', name = 'EUR' WHERE id = b.id;
      CONTINUE;
    END IF;
    -- Euros were there too: one asset stays, and an account that has both has their sum.
    FOR h IN SELECT * FROM holdings WHERE asset_id = b.id LOOP
      UPDATE holdings o SET note = nullif(concat_ws(' · ', o.note, h.note), '') WHERE o.account_id = h.account_id AND o.asset_id = eur;
      IF FOUND THEN
        PERFORM api.as_user(h.user_id);
        PERFORM api.store_holding(h.account_id, eur, h.quantity, h.avg_cost, h.cost_currency, h.provider_price, h.provider_price_currency, h.provider_value, h.provider_value_currency, true);
      ELSE
        UPDATE holdings SET asset_id = eur WHERE id = h.id;
      END IF;
    END LOOP;
    UPDATE purchases SET asset_id = eur WHERE asset_id = b.id;
    UPDATE recurring_investments SET asset_id = eur WHERE asset_id = b.id;
    UPDATE investment_income SET asset_id = eur WHERE asset_id = b.id;
    UPDATE alert_rules SET asset_id = eur WHERE asset_id = b.id;
    UPDATE watchlist w SET asset_id = eur WHERE asset_id = b.id AND NOT EXISTS (SELECT 1 FROM watchlist o WHERE o.user_id = w.user_id AND o.asset_id = eur);
    UPDATE prices_latest SET asset_id = eur WHERE asset_id = b.id AND NOT EXISTS (SELECT 1 FROM prices_latest o WHERE o.asset_id = eur);
    UPDATE price_history p SET asset_id = eur WHERE asset_id = b.id AND NOT EXISTS (SELECT 1 FROM price_history o WHERE o.asset_id = eur AND o.day = p.day);
    DELETE FROM assets WHERE id = b.id;
  END LOOP;
END $$;
SELECT api.leva_to_euro();

-- ===========================================================================
-- Database role for the app
-- ===========================================================================
-- Row-level security needs a role that is not a superuser: the local server switches to this one with
-- SET ROLE as soon as the schema has run (openDb in server/db.ts). It never logs in.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kontomate_app') THEN
    CREATE ROLE kontomate_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public, api TO kontomate_app;
-- The role works with data only; up to 0.1.2 it could also create objects in public (from the hosted version).
REVOKE CREATE ON SCHEMA public FROM kontomate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO kontomate_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO kontomate_app;
GRANT SELECT ON ALL TABLES IN SCHEMA api TO kontomate_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA api TO kontomate_app;
-- The two SECURITY DEFINER price jobs run past row-level security: only kontomate_app may call them,
-- not every role on the server (functions are executable by PUBLIC by default).
REVOKE EXECUTE ON FUNCTION api.job_price_targets(), api.job_store_prices(jsonb) FROM PUBLIC;
-- Limits for every connection that logs in as this role (security audit hardening, 05.11.2026): no single statement runs
-- longer than 2 minutes, no transaction sits idle, and a runaway query can't fill the disk with temp files.
-- They take effect at login only, so not for the app, which uses SET ROLE.
ALTER ROLE kontomate_app SET statement_timeout = '120s';
ALTER ROLE kontomate_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE kontomate_app SET temp_file_limit = '1GB';
-- Tables and sequences the same admin role creates later get the same rights, so a new table works even
-- when the schema file runs after this one.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kontomate_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO kontomate_app;
-- Table statistics, at every start: nothing else collects them here (no autovacuum), and without them queries over many
-- transactions take up to ten times as long.
ANALYZE transactions, balance_snapshots, net_worth_snapshots, holdings, purchases, imported_files, accounts, categories;
