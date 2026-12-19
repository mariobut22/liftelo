# Liftelo – popis za izdanje na produkciju (develop → main)

> Pripremljeno 2026-11-05 (project lead). Produkciju mijenja SAMO Mario: PR-ovi se spajaju njegovom rukom, a produkcijske SQL migracije pokreće on nakon backupa. Ovaj popis ne pokreće ništa; samo kaže što, kojim redom i na što paziti.

## 0. Prije svega: hitni sigurnosni hotfix (neovisno o velikom izdanju)
- **PR #7** (`hotfix/tenant-isolation` → `main`) sadrži popravke iz sigurnosne revizije (`docs/security-audit-2026-11.md`) i zaštitu uploada u `deploy.yml`. **Preporuka: spojiti ga PRIJE velikog izdanja**, jer je produkcija izložena (datoteke bez prijave, tuđe podatke po ID-u, lozinka u logu...).
- Prije merge-a: backup produkcijske baze + provjera `backend/uploads` na serveru (stari deploy je brisao uploade koji nisu u gitu).
- Nakon merge-a pokreće se produkcijski deploy (kratak restart). Provjeriti: prijava, slike i potpisi vidljivi u aplikaciji, PDF izvoz, promjena lozinke, onemogućavanje korisnika.
- **Rotirati lozinke** korisnika čije su prijave možda završile u PM2 logu ili GitHub izlazu `staging-logs`: stara `login` ruta je u log ispisivala tijelo zahtjeva (lozinku u čistom tekstu).

## 1. Velike promjene za korisnike u izdanju (obavijestiti kupce ako ih ima)
- Novi paketi i cijene (Starter 79 €, Pro 179 €, Corporate 399 €), limiti admina/servisera po paketu, trial 14 dana.
- **Istek triala / neplaćeno = aplikacija samo za pregled** (admin ne unosi, serviser ne kreira RMS/intervencije). Viewer je uvijek samo za pregled.
- Višefirmski rad je isključen (izbornik firmi nestaje; tvrtke ostaju u bazi).
- Prijevodi (HR/EN), odabir jezika vezan uz račun, PDF na jeziku sučelja, e-mailovi i obavijesti na jeziku primatelja.
- Novi izgled Početne, popravljen mobilni prikaz, popravljen potpis prstom.
- Uploadi (slike, potpisi) vide se samo prijavljenim korisnicima te tvrtke.

## 2. ⚠️ NAJVEĆI RIZIK: postojeće tvrtke na produkciji mogu se odmah zaključati
Dosad se `trial_ends_at` nigdje nije provodio. Nakon izdanja `getAccessState` zaključava svaku tvrtku sa `status='trial'` i `trial_ends_at` u prošlosti (i `past_due`/`suspended`/`canceled`) – **odmah, bez upozorenja**. Prije izdanja provjeriti stanje na produkciji (read-only):
```sql
SELECT c.id, c.name, cs.status, sp.code AS plan, cs.trial_ends_at, cs.current_period_end
FROM company_subscriptions cs JOIN companies c ON c.id = cs.company_id JOIN subscription_plans sp ON sp.id = cs.plan_id
ORDER BY cs.status, cs.trial_ends_at;
```
Za svaku tvrtku odluka (Mario): (a) plaćeni/pilot kupac → dodijeliti razdoblje (npr. status `active`, `current_period_end` +1 do 12 mjeseci) ili produžiti trial; (b) probni kupac → produžiti trial (npr. +14/30 dana) kao "grace". Moguća jednokratna SQL naredba za grace (pokrenuti nakon backupa i NAKON migracija iz točke 4):
```sql
UPDATE company_subscriptions SET trial_ends_at = DATE_ADD(NOW(), INTERVAL 30 DAY)
WHERE status = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at < NOW());
```
Superadmin ploča (faza 2) dobiva akcije "produži trial / besplatno razdoblje" s audit zapisom – nakon izdanja se tim putem rješavaju pojedinačne tvrtke.

Također: tvrtke na starom "starter" (besplatan, 3 mjesta) i "pro" (29 €, 10 mjesta) prelaze na nove pakete s limitima po ulozi; migracija `20261102_update_subscription_plans_role_limits.sql` automatski postavlja `*_limit_override` tvrtkama koje su trenutno IZNAD novog limita (grandfathering). Provjeriti rezultat upitom iz točke 4.

## 3. Okolina (env) na produkcijskom serveru (samo imena, vrijednosti nikad u git)
`backend/.env`: `SESSION_SECRET`, `DB_*`, `APP_URL`, `NODE_ENV`, `PORT`; e-mail: `SMTP_*` i **`EMAIL_WORKER_ENABLED=true`** (obavijesti sada idu samo kroz outbox – bez SMTP-a i workera nema e-mailova); OAuth (`GOOGLE_OAUTH_*`, `APPLE_OAUTH_*`, `OAUTH_ALLOWED_APP_ORIGINS`) ako se koriste; Stripe (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) tek kad su napravljene cijene u Stripeu i upisani `stripe_price_id`; `MULTI_COMPANY_ENABLED` NE postavljati (zadano isključeno); **`LEGAL_ACCEPTANCE_ENABLED` NE postavljati (ili `false`) dok pravne stranice nisu objavljene i `LEGAL_VERSIONS` postavljen na datum stupanja na snagu (§8a)** – inače produkcija prikazuje kvačicu i blokirajući dijalog koji vode na nepostojeće stranice. Build frontenda: `VITE_*` varijable nisu obavezne (zadani API je `/api`).

## 4. Migracije baze: pokretati samo po ovom popisu, ovim redom (nakon backupa)
**Nakon izdanja 2026-11-11:** za novije migracije (npr. `20261119_backfill_rms_overview.sql`) u radnom toku Production migrate odaberi `sql` = `backfill_rms_overview`; `release_2026_11` je veliki paket koji je već primijenjen.

**Najlakše (i s mobitela):** GitHub → Actions → **Production migrate** → Run workflow → `target=production`, `confirm=MIGRIRAJ PRODUKCIJU`. Radi backup pa migracije (isprobano na stagingu). Ručno pokretanje ispod je rezerva.

**Prečac:** sve migracije ovog izdanja, redom i bez one zabranjene, su u jednoj datoteci **`docs/production-migrations-2026-11.sql`** (testirana dvaput zaredom, ponovljiva). Dovoljno je nju pokrenuti na produkcijskoj bazi nakon backupa, pa pokrenuti provjeru ispod. Popis u nastavku ostaje kao objašnjenje što je u njoj.

Prvo provjeriti što već postoji na produkciji (migracije su napisane da se mogu ponovno pokrenuti, ali pazi na redoslijed):
```sql
SHOW TABLES LIKE 'company_subscriptions'; SHOW TABLES LIKE 'billing_events'; SHOW TABLES LIKE 'user_identities';
SHOW COLUMNS FROM users LIKE 'language'; SHOW COLUMNS FROM users LIKE 'last_active_company_id';
SHOW COLUMNS FROM companies LIKE 'default_language'; SHOW COLUMNS FROM subscription_plans LIKE 'admin_limit';
```
Redoslijed (datoteke u `backend/migrations/`):
1. `20260302_add_company_default_language.sql`, `20260307_add_user_language.sql` – ako stupci ne postoje.
2. `20261025_add_company_profile_fields.sql`, `20261025_add_users_last_active_company.sql`, `20261025_add_user_identities.sql` – ako ne postoje.
3. `20261025_add_subscriptions_foundation.sql` – tablice pretplata (stvara i zadane planove).
4. `20261027_add_stripe_billing_mvp.sql` – Stripe stupci i `billing_events`.
5. `20261102_update_subscription_plans_role_limits.sql` – limiti po ulozi, plan Corporate, override stupci, grandfathering (⚠ postavlja cijene 29/59/119 € i trial 7 dana; zato odmah sljedeći korak).
6. `20261105_superadmin_overview_indexes.sql` – indeksi za superadmin pregled (bezopasno).
7. `20261106_update_plan_prices_trial14.sql` – **cijene 79/179/399 € i trial 14 dana (mora biti nakon koraka 5)**.
7b. **Nakon izdanja 2026-11-11 (nove cijene 2026-12-01):** `20261201_update_plan_prices_149_299_649.sql` – 149/299/649 € bez PDV-a (očekivano 14900/29900/64900). Mora ići NAKON koraka 7. Production-migrate workflow treba proširiti da ga podržava.
7c. **Limit dizala (2026-12-01):** `20261202_plan_elevator_limit.sql` – dodaje `subscription_plans.elevator_limit` (starter 50, pro 200, corporate NULL) i `company_subscriptions.elevator_limit_override`; re-runnable. Pokrenuti NAKON 7b i nakon backupa. Firme koje već imaju više dizala od limita ostaju (grandfathered, ne mogu dodavati nova): prije pokretanja provjeriti `SELECT company_id, COUNT(*) FROM elevators GROUP BY company_id` i javiti im. Production-migrate workflow treba proširiti da ga podržava.
7a. Novije migracije, redom (sve aditivne i sigurne za ponovno pokretanje): `20261107_superadmin_monitoring_indexes.sql`, `20261108_elevators_qr_token.sql`, `20261109_intervention_photos.sql`, `20261110_legal_acceptances.sql`, `20261111_offline_client_request_id.sql`, `20261112_company_closure.sql`, `20261113_findings.sql`, `20261114_report_signature_completion.sql`, `20261115_work_lines.sql` (tablice radova/materijala + `report_snapshots.core_hash`). Pravni dio i javne stranice: vidi §8a.
8. Zatim (po odluci iz točke 2) grace/dodjela razdoblja.
**NE pokretati:** `20261102_grant_rijeka_dizalo_one_month.sql` (jednokratno, samo staging – dao bi Corporate tvrtkama korisnika `info@rijeka-dizalo.hr`).
Provjera nakon migracija:
```sql
SELECT code, price_cents, admin_limit, technician_limit, trial_days FROM subscription_plans ORDER BY price_cents;
SELECT cs.company_id, sp.code, cs.status, cs.trial_ends_at, cs.admin_limit_override, cs.technician_limit_override FROM company_subscriptions cs JOIN subscription_plans sp ON sp.id = cs.plan_id;
```
(očekivano: 7900/17900/39900, trial 14, sve tvrtke s pretplatom).

## 5. Redoslijed izdanja
1. Hotfix PR #7 spojen i provjeren (točka 0).
2. Backup baze i `backend/uploads`.
3. Pokretanje migracija (točka 4) – prije deploya nove verzije (nova verzija očekuje nove stupce); stara verzija ih ignorira.
4. Merge PR-a `develop` → `main` (deploy produkcije).
5. Grace/dodjela razdoblja postojećim tvrtkama (točka 2) – odmah nakon deploya, prije nego korisnici naiđu na zaključavanje (ili prije deploya, ako migracije već postoje).
6. Smoke test (točka 6).

## 6. Smoke test nakon izdanja (admin račun, pa serviser, pa viewer)
- Prijava (lozinka, Google ako se koristi), osvježavanje stranice ostaje na istom URL-u.
- Početna: "Treba odmah", kartice; Lokacije/RMS/Intervencije/Radni nalozi otvaraju se; novi RMS s potpisom prstom (više poteza); PDF izvoz (hr i en); slike i potpisi se vide.
- Postavke → Naplata: tri paketa s cijenama; pozivnica korisnika (limit po ulozi); viewer ne može ništa upisati.
- Superadmin ploča: točni planovi i istek triala.
- E-mail: pozivnica stiže (SMTP + worker), jedna obavijest = jedan e-mail.

## 7. Povratak (rollback)
- Aplikacija: `git revert` spajanja u `main` (nikad force-push) pa novi deploy.
- Baza: migracije su aditivne (stupci, tablice, indeksi); stara verzija ih ignorira. Jedino se cijene/limiti/trial mijenjaju UPDATE-om – za povratak vratiti iz backupa ili ručno. Backup prije izdanja je obavezan.

## 8a. Pravni preduvjeti za javni go-live (aplikacija ih sada traži, ali tekstovi još nisu objavljeni)
1. Objaviti pravne stranice po `docs/legal-drafts/PUBLISH.md` (nakon odgovora na `OPEN-QUESTIONS.md` i pregleda odvjetnika). Dok nisu objavljene, `LEGAL_ACCEPTANCE_ENABLED` ostaje nepostavljen/`false` na produkciji (kvačica i blokirajući dijalog se ne prikazuju; od 2026-11-16 sklopka je na backendu, zadano ISKLJUČENA).
2. Potvrditi konačne URL-ove stranica. Ako se razlikuju od zadanih (`https://liftelo.app/privatnost.html`, `uvjeti.html`, `obrada-podataka.html`; en: `privacy.html`, `terms.html`, `dpa.html`), postaviti build varijable `VITE_LEGAL_PRIVACY_URL`, `VITE_LEGAL_TERMS_URL`, `VITE_LEGAL_DPA_URL` (ili `..._HR` / `..._EN`) u deploy buildu i ponovno izgraditi frontend.
3. U `backend/utils/legal.js` postaviti `LEGAL_VERSIONS` na datum stupanja na snagu objavljenih tekstova (npr. `2026-12-01`); time svi korisnici pri sljedećem ulasku prihvaćaju stvarne tekstove.
4. Pokrenuti migracije `20261110_legal_acceptances.sql` i `20261112_company_closure.sql` (staging: `staging-migrate` nakon deploya; produkcija: Mario ručno nakon backupa). Izvoz podataka i anonimizacija ne traže migraciju.
4a. Tek NAKON koraka 1-4: u `backend/.env` na produkciji postaviti `LEGAL_ACCEPTANCE_ENABLED=true` i restartati backend (kvačica pri registraciji + blokirajući dijalog za postojeće korisnike se uključuju). Provjera: `GET /api/legal/config` vraća `{"acceptance_enabled":true}`.
5. Potvrditi rok čuvanja nakon zatvaranja firme (zadano 30 dana, vidi odluke) i ostala otvorena pitanja iz `docs/legal-drafts/OPEN-QUESTIONS.md`.

## 8. Otvoreno (ne blokira izdanje, ali treba odluku)
Stripe cijene i `stripe_price_id` (do tada plaćeni paketi se aktiviraju samo preko superadmina), rotacija Slack/Google ključeva, "pregled kao tvrtka", 2FA superadmina, popis u `docs/project-status.md`.

## IZDANJE 2026-12 (kratko)
1. Workflow **Production migrate**: target=production, sql=`release_2026_12`, confirm `MIGRIRAJ PRODUKCIJU` (pokreće Mario; prije toga provjerena rehearsal na stagingu). Paket: `docs/production-migrations-2026-12.sql`.
2. Provjera: log kaže `VERIFIED: prices 14900,29900,64900`.
3. Spajanje PR-a `develop` -> `main` (Mario). Nakon deploya jednom se svi moraju ponovo prijaviti (sesije su prvi put u bazi).
4. Smoke test: login, Postavke -> Pretplata (dizala x/y), Korisnici, Kalendar, nova lokacija s dizalom.
5. Web: spojiti `website-redesign` u `develop` (automatski deploy na liftelo.app).

## IZDANJE 2026-12b (jamstva)
1. Backup baze (isti postupak kao u izdanju 2026-12). Migracija je jedna aditivna `CREATE TABLE IF NOT EXISTS`: `backend/migrations/20261203_warranties.sql`, paket `docs/production-migrations-2026-12b.sql`; pokreće se workflowom "Production migrate" (ref `develop`, target production, sql `release_2026_12b`, confirm `MIGRIRAJ PRODUKCIJU`; backup se radi automatski; provjera cijena mora ostati `VERIFIED`).
2. Bez migracije aplikacija radi (jamstva se samo ne prikazuju; API 503 `warranties_unavailable`), pa redoslijed migracije i PR-a nije kritičan; preporuka: migracija prije spajanja PR-a.
3. Provjera nakon izdanja: `SELECT COUNT(*) FROM warranties;` (0 na početku), u aplikaciji Lokacija > Jamstva > dodaj jamstvo; kartica na Početnoj.

## IZDANJE 2026-12c (servisna knjižica)
1. Backup baze (isti postupak kao u izdanju 2026-12). Migracija je jedna aditivna `CREATE TABLE IF NOT EXISTS`: `backend/migrations/20261204_elevator_records.sql`, paket `docs/production-migrations-2026-12c.sql`; pokreće se workflowom "Production migrate" (ref `develop`, target production, sql `release_2026_12c`, confirm `MIGRIRAJ PRODUKCIJU`; backup automatski; provjera cijena mora ostati `VERIFIED`). Ne pokretati prije nego je staging probni prolaz (target staging) prošao.
2. Bez migracije aplikacija radi (knjižica pokazuje samo povijest, zapisi se ne mogu dodavati; API 503 `elevator_records_unavailable`); preporuka: migracija prije spajanja PR-a.
3. Provjera nakon izdanja: `SELECT COUNT(*) FROM elevator_records;` (0 na početku); u aplikaciji Lokacija > Dizala > "Servisna knjižica" > Dodaj zapis (godišnji pregled: provjeri "vrijedi do"); PDF se otvara; kartica "Rokovi dizala" na Početnoj.

## IZDANJE 2026-12d (povijest vezana na ID dizala)
1. Backup baze (isti postupak kao u izdanju 2026-12). Redoslijed: PRVO 12c (servisna knjižica), ZATIM 12d. Migracija `backend/migrations/20261205_history_elevator_id.sql`, paket `docs/production-migrations-2026-12d.sql`; workflow "Production migrate" (ref `develop`, target production, sql `release_2026_12d`, confirm `MIGRIRAJ PRODUKCIJU`; backup automatski; provjera cijena mora ostati `VERIFIED`). Prije toga probni prolaz na stagingu (target staging).
2. Što radi: dodaje nullable stupac `elevator_id` (+ indeks) na `rms_visit_items` i `intervention_items` i jednokratno ga popunjava gdje tvrtka + lokacija + naziv odgovaraju točno jednom dizalu; ne mijenja nijedan drugi stupac povijesti; potpisani kvarovi se ne diraju. Sigurno za ponovno pokretanje.
3. Očekivano nakon migracije (zadnji SELECT-ovi paketa): `elevator_id_columns` = 2, `new_indexes` = 4 (2 nova indeksa x 2 stupca), `duplicate_label_groups` = 0. `rms_visit_items_null_elevator_id`, `intervention_items_null_elevator_id`, `findings_null_elevator_id` = broj redaka bez id-a: povijest obrisanih ili ranije preimenovanih dizala, dvosmislenih naziva i (samo kvarovi) potpisanih izvješća; obično 0 ili malo. Ako je broj velik, javi prije spajanja PR-a. Zapiši brojeve.
4. Rollback: stupac je aditivan, aplikacija radi i sa i bez njega (čitanje pada na vezu po nazivu kad stupca nema ili je NULL; zapisi se spremaju bez id-a). Ako treba vratiti kod: `git revert` bez diranja baze; stupac može ostati. Bez migracije promjena NAZIVA dizala vraća 503 `elevator_rename_unavailable` (da povijest ne ostane bez veze) – ostala polja dizala rade.
5. Provjera nakon izdanja: preimenuj dizalo koje ima povijest (Lokacija > Dizala > Uredi) pa otvori njegovu servisnu knjižicu: RMS, intervencije, kvarovi i sljedeći RMS moraju ostati; u knjižici i u dijalogu piše "ID dizala #<id>"; novi RMS (i izvanmrežni zapis poslan kasnije) pojavljuje se u knjižici pod novim nazivom.

## IZDANJE 2026-12e (eskalatori)
1. Backup baze (isti postupak kao u izdanju 2026-12). Redoslijed: 12c, 12d, ZATIM 12e. Migracija `backend/migrations/20261206_unit_type.sql`, paket `docs/production-migrations-2026-12e.sql`; workflow "Production migrate" (ref `develop`, target production, sql `release_2026_12e`, confirm `MIGRIRAJ PRODUKCIJU`; backup automatski; provjera cijena mora ostati `VERIFIED`). Prije toga probni prolaz na stagingu (target staging, `staging-migrate` nakon deploya).
2. Što radi: dodaje stupac `elevators.unit_type` (`'elevator'` | `'escalator'`, DEFAULT `'elevator'`) + indeks `(company_id, unit_type)`. Sva postojeća dizala ostaju dizala; ne dira nijednu tablicu povijesti. Sigurno za ponovno pokretanje.
3. Očekivano nakon migracije (zadnji SELECT-ovi paketa): `unit_type_columns` = 1, `unit_type_index_columns` = 2, `escalators` = 0, `invalid_type` = 0, `elevators` = broj dizala tvrtki.
4. Bez migracije aplikacija radi (sve je dizalo; dodavanje eskalatora i uvoz retka s tipom eskalator vraćaju 503 `unit_type_unavailable`). Preporuka: migracija prije spajanja PR-a.
5. Rollback: stupac je aditivan; `git revert` koda bez diranja baze (eskalatori bi se tada u staroj aplikaciji prikazivali kao dizala).
6. Odluka (Mario): broje li se eskalatori u limit dizala paketa (zasad DA, isti limit; vidi `docs/decisions.md` i `docs/project-status.md`). Promjena je jedno mjesto u kodu.
7. Provjera nakon izdanja: Lokacija > Dizala > "Dodaj eskalator" (serijski broj, komentar); kartica ima oznaku "Eskalator"; Novi RMS za eskalator; servisna knjižica eskalatora ("Servisna knjižica eskalatora", "ID uređaja #"); PDF RMS-a pokazuje "Stavke po uređajima".

## IZDANJE 2026-12i (NOVI CJENIK + funkcije po paketu)
1. Redoslijed: backup baze; prvo 12 ... 12h, pa ZATIM 12i. Migracija `backend/migrations/20261211_new_pricing_plans.sql`, paket `docs/production-migrations-2026-12i.sql`; workflow "Production migrate" (ref `develop`, sql `release_2026_12i`, confirm `MIGRIRAJ PRODUKCIJU`); migraciju pokreni PRIJE merge-a develop -> main, a PR mergeaj odmah nakon (stari kod bi novim firmama dao neaktivni `starter`).
2. Što radi: 4 nova plana (Start 39 / Standard 89 / Premium 179 / Enterprise od 299 EUR), pretplate starter->start, pro->standard, corporate->enterprise (override-i limita ostaju), stari planovi neaktivni, stupac `stripe_price_id_yearly`. **POSLJEDICA za postojeće firme:** firma koja je bila na Starteru gubi servisnu knjižicu, jamstva, ponavljajuće naloge + kalendar i push (podaci ostaju, funkcija je zaključana); na Standardu se gasi share link; firme u probnom roku zadržavaju sve funkcije. Provjeri na produkciji prije izdanja koje firme su plaćene na starter/pro i da su OK s time (Mario odlučuje).
3. Stripe (prije naplate): kreirati proizvode Start/Standard/Premium s cijenama 39/89/179 EUR (+ godišnje 390/890/1790), tax exclusive, upisati `price_...` ID-eve SQL-om (`docs/infrastructure.md` §12).
4. Provjera na stagingu (nakon deploya + `staging-migrate`): Postavke > Pretplata pokazuje 4 kartice (Enterprise "od 299 €" + "Kontaktirajte nas"); firma na Startu: Jamstva/Servisna knjižica/Kalendar/Ponavljajući nalozi/share link/push pokazuju "Dostupno od paketa Standard/Premium" (ne prazno, ne greška); firma u probnom roku vidi sve; superadmin > promijeni plan > Standard otključava, vraćanje na Start zaključava a podaci ostaju; dodavanje 101. dizala na Startu javlja limit.

## IZDANJE 2026-12h (dodjela lokacija serviserima)
1. Backup baze; redoslijed: 12c-12g pa ZATIM 12h. Migracija `backend/migrations/20261209_location_assignments.sql`, paket `docs/production-migrations-2026-12h.sql`; workflow "Production migrate" (ref `develop`, sql `release_2026_12h`, confirm `MIGRIRAJ PRODUKCIJU`).
2. Što radi: nova tablica `location_assignments` (samo dodavanje, povijest). Bez migracije aplikacija radi, značajka je skrivena.
3. Provjera: Raspored (admin) -> dodijeli lokacije serviseru; serviser na Home vidi "Moji RMS-ovi"; Lokacije imaju značku i filter Moje/Sve/Nedodijeljene.

## IZDANJE 2026-12g (upitnik pri registraciji)
1. Backup baze; redoslijed: 12c-12f pa ZATIM 12g. Migracija `backend/migrations/20261208_company_signup_profile.sql`, paket `docs/production-migrations-2026-12g.sql`; workflow "Production migrate" (ref `develop`, sql `release_2026_12g`, confirm `MIGRIRAJ PRODUKCIJU`).
2. Što radi: nova tablica `company_signup_profile` (samo dodavanje). Bez migracije aplikacija radi, odgovori upitnika se ne spremaju.
3. Provjera: nova registracija -> `/welcome` -> odgovori vidljivi u superadmin detalju firme.

## IZDANJE 2026-12f (formalni PDF-ovi + vrsta lokacije)
1. Backup baze (isti postupak kao u izdanju 2026-12). Redoslijed: 12c, 12d, 12e, ZATIM 12f. Migracija `backend/migrations/20261207_location_type_address.sql`, paket `docs/production-migrations-2026-12f.sql`; workflow "Production migrate" (ref `develop`, target production, sql `release_2026_12f`, confirm `MIGRIRAJ PRODUKCIJU`; backup automatski; provjera cijena mora ostati `VERIFIED`). Prije toga probni prolaz na stagingu.
2. Što radi: dodaje `locations.location_type` (DEFAULT `'residential'`), `postal_code`, `city`. Sve postojeće lokacije postaju "stambena zgrada" (u PDF-ovima dobivaju prefiks "Stambena zgrada"); firme treba prebaciti na vrstu "Firma" (Lokacija > Uredi). Ne dira tablice povijesti.
3. Očekivano nakon migracije (zadnji SELECT-ovi paketa): 3 stupca u `information_schema`, `invalid_type` = 0.
4. Bez migracije aplikacija radi (PDF-ovi bez prefiksa, nova vrsta/poštanski/grad vraćaju 503 `location_type_unavailable`). Izgled PDF-ova (crno-bijeli) ne traži migraciju.
5. Rollback: stupci su aditivni; `git revert` koda bez diranja baze. Zamrznuti potpisani PDF-ovi se ne mijenjaju.
6. Provjera nakon izdanja: nova lokacija (vrsta, poštanski, grad); RMS, intervencija, radni nalog i servisna knjižica PDF za stambenu zgradu i za firmu (prefiks samo kod stambene); sve crno-bijelo; potpisani RMS preuzet s prije izdanja izgleda isto kao prije.

## 9. Public launch checklist (javna registracija -> probni rok -> plaćanje; dodano 2026-11-29)
Cilj: stranac otvori `app.liftelo.app/register`, dobije 14 dana, plati karticom. Redoslijed; svaki korak označi kad je gotov. Imena env varijabli (vrijednosti NIKAD u git/dokumente):
1. **Stripe cijene (Mario):** u Stripeu (račun TECHNIQUE d.o.o.) napraviti 3 mjesečne cijene (iznosi = `subscription_plans.price_cents`, trenutno 149 / 299 / 649 EUR bez PDV-a prema odluci 2026-12-01; provjeriti u bazi) i upisati njihove ID-eve u `subscription_plans.stripe_price_id` (`starter`, `pro`, `corporate`) – SQL ručno na produkciji nakon backupa ili superadmin/ops. Dok nisu upisani, UI pokazuje "Online plaćanje još nije dostupno" (nema greške, ali nitko ne može platiti).
2. **Stripe ključevi + webhook (Mario):** env `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `APP_URL` (= `https://app.liftelo.app`). U Stripe Dashboardu webhook na `https://app.liftelo.app/api/billing/webhook` s događajima `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`; uključiti Customer portal (promjena paketa, kartica, otkazivanje).
3. **Probni rok / naplata – odluka (Mario):** potvrditi pravilo iz `docs/decisions.md` (2026-11-29): checkout ne daje novu probu; kartica se uzima odmah, prva naplata kad istekne postojeći rok. Nakon odluke provjeriti na stagingu s Stripe TEST ključem: nova registracija -> Pretplati se -> u Stripe Dashboardu pretplata ima `trial_end` = kraj probe.
4. **SMTP (Mario):** env `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `EMAIL_WORKER_ENABLED` (zadano uključeno); provjera: Postavke > E-mail > probni e-mail stigne. Bez SMTP-a NE uključivati potvrdu e-maila.
5. **Potvrda e-maila (opcionalno):** migracija `20261129_email_verification.sql` (staging: `staging-migrate` nakon deploya; produkcija: Mario nakon backupa; dodati je u paket izdanja), pa env `REQUIRE_EMAIL_VERIFICATION=true` + restart. Prije uključivanja: `UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL` ako postojeće korisnike ne treba tražiti potvrdu. Test: registracija -> stigne e-mail -> link -> traka nestaje; pozivanje korisnika prije potvrde vraća "potvrdite e-mail".
6. **Pravna sklopka:** objaviti pravne stranice i tek tada `LEGAL_ACCEPTANCE_ENABLED=true` (točka 8a). Javna registracija bez Uvjeta/Privatnosti = pravni rizik; odluka je Marijina (`docs/decisions.md`).
7. **Zaštita registracije:** zadani limiti (5 registracija/sat/IP, 30 pokušaja/sat/IP, 40 registracija/10 min) su u kodu; po potrebi env `SIGNUP_MAX_PER_IP_PER_HOUR`, `SIGNUP_MAX_ATTEMPTS_PER_IP_PER_HOUR`, `SIGNUP_MAX_PER_10_MIN_GLOBAL`. Za veliki ured iza jednog IP-a (npr. sajam) privremeno podići. Pratiti `/superadmin` ("Samostalne registracije" + blokirani pokušaji).
8. **Smoke test na produkciji (nakon objave):** (a) nova registracija u anonimnom prozoru (mobitel): vidljiva poruka "14 dana besplatno", karta dobrodošlice na Home, vodič za uvoz; (b) Postavke > Pretplata: 3 paketa s cijenama, "Pretplati se" -> Stripe checkout -> povratak, status Aktivno (ili Probno do kraja roka); (c) probni račun postavljen na istekao (superadmin) -> samo za čitanje, "Pretplati se" + "Izvezi moje podatke" rade; (d) superadmin `/superadmin` vidi novu firmu i brojku registracija.
9. **Ne zaboraviti:** podrška (e-mail/kontakt u poruci "Online plaćanje još nije dostupno" i na stranici), cjenik i uvjeti na javnom sajtu, backup prije svake produkcijske migracije, plan za slučaj zlouporabe (blokiranje IP-a na Apacheu; limiti su samo u memoriji procesa pa ih restart briše).

## IZDANJE 2026-12j (BETA_MODE)
- Bez migracije. Aplikacija je besplatna beta: `BETA_MODE` je zadano UKLJUČEN (ne treba ništa postaviti). Nitko se ne zaključava (osim superadmin suspend), sve funkcije otključane, limit dizala najmanje 600, checkout vraća 409 `beta_free`.
- **POZOR kod izdanja:** firme koje su na produkciji već zaključane (istekla proba / `past_due` / `canceled`) postaju odmah otključane, osim `suspended`. To je namjera.
- Smoke test (staging pa produkcija): Register pokazuje "Beta: besplatno"; uz logo oznaka "Beta" + zatvorivi baner; Postavke > Pretplata: 4 paketa s cijenama i "Besplatno tijekom bete", nema gumba za plaćanje; stara firma s isteklom probom može pisati; Start firma otvara Jamstva/Servisnu knjižicu/Kalendar.
- Kraj bete: koraci u `docs/infrastructure.md` §36 (najava 30 dana unaprijed, svježi probni rok postojećim firmama, `PROD_ENV_BETA_MODE=false`).
