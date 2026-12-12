# Usporedba transakcijskih e-mail (SMTP) servisa

Datum: 2026-12-08 · autor: `business` · status: PRIJEDLOG, odluka je Marijina.

## Preporuka
- **Izbor: Brevo** (SMTP relay + API, EU tvrtka/EU hosting, besplatno 300 mailova/dan = do ~9.000/mj, dovoljno za cilj od ~10k/mj uz mali rast; plaćeni paket tek kad zatreba).
- **Rezervni: Mailgun** s EU regijom (SMTP, EU regija na svakom paketu, predvidiva cijena 15 USD/10k, 35 USD/50k).
- Razmotriti kasnije: Amazon SES (najjeftiniji pri velikom obujmu, ali više posla oko postavljanja; nema više vlastitog besplatnog paketa za nove račune).
- Ne preporučeno: Postmark (podaci samo u SAD-u, praktički nema besplatnog paketa), Resend (podaci o računu u SAD-u; EU je samo regija slanja, i to na plaćenim paketima).

## Kontekst iz koda (pročitano 2026-12-08)
- `backend/utils/mailer.js`: nodemailer `createTransport` s `SMTP_HOST`, `SMTP_PORT` (zadano 587), `SMTP_SECURE` (`true` samo za port 465), `SMTP_USER`/`SMTP_PASS`, `SMTP_FROM` (zadano `no-reply@liftelo.local`). Dakle, SVAKI SMTP servis radi bez promjene koda.
- E-mailovi idu kroz `email_outbox` + worker (`EMAIL_WORKER_ENABLED`); worker uzima do 20 mailova po ciklusu (`utils/email-worker.js`), pa se dnevna ograničenja besplatnih paketa moraju pratiti u outboxu (greška pri slanju = ponovni pokušaj).
- `APP_URL` služi za linkove u mailovima (pozivnice, reset, verifikacija).

## Tablica (cijene u USD kako ih navode izvori; PDV/porezi izvan računice)
| | Besplatno | ~3k/mj | ~10k/mj | ~50k/mj | EU podaci / DPA | SMTP | Napomena |
|---|---|---|---|---|---|---|---|
| **Brevo** | 300/dan (≈9k/mj) | 0 | 0 do ~9k; više = plaćeno (Starter od 9 USD za 5k; 10k/50k NISAM potvrdio) | nepotvrđeno | EU (Francuska/Belgija po Brevo izjavi; DPA postoji; US podprocesori po trećoj strani) | Da (besplatni SMTP relay) | Besplatni paket: dnevni limit; logo/branding nisam potvrdio |
| **Resend** | 3.000/mj, 100/dan | 0 | Pro 20 | Pro 20 (50k) | Podaci računa u SAD-u; EU samo regija slanja (eu-west-1, na Pro/Scale); DPA + SCC + DPF | SMTP nisam potvrdio iz službenog izvora | Besplatno: 100/dan |
| **Mailgun** | 100/dan (≈3k/mj) | 0 (uz ≤100/dan) | Basic 15 (10k) | Foundation 35 (50k) | EU regija na svakom paketu (bira se po domeni, ne mijenja se kasnije); DPA | Da | Preplata: 1,10-1,80 USD/1k (izvori se razlikuju) |
| **Postmark** | 100/mj | Basic 15 (10k) | Basic 15 | nepotvrđeno (izračun: 15 + 40k×1,80/1k = ~87 na Basic) | Samo SAD, bez planova za EU; DPA + SCC | Da | Najbolja reputacija po glasu, ali skup i bez EU |
| **Amazon SES** | nema za nove račune (od 2026-07-21 samo do 200 USD AWS kredita) | ≈0,30-0,48 | ≈1,00-1,60 | ≈5-8 | EU regije (npr. Frankfurt, Irska); AWS DPA | Da | 0,10 USD/1k à la carte; novi računi na planu Essentials 0,16 USD/1k (izračun); izlaz iz sandboxa traži zahtjev AWS-u |

Izračuni za SES i Postmark su moji (cijena po 1k × obujam), ne cijene s pricing stranice. Dedicated IP: nije potreban pri ovom obujmu.

## Kriteriji koje NISAM mogao potvrditi (označeno)
- Točne cijene Brevo za 10k i 50k mailova/mj (izvori navode samo "od 9 USD za 5.000").
- Je li na Brevo besplatnom paketu u mailove dodan Brevo logo/footer.
- Službena potvrda da Resend nudi SMTP (izvori ga spominju, službenu dokumentaciju nisam pročitao).
- Cijena SES-a u eu-central-1 u USD (aws.eu navodi 0,09868 EUR/1k, ali ne i regiju).
- Isporučivost: javnih neovisnih brojki nisam našao koje bih smio navesti; za sve je ovisna o postavljenoj domeni (SPF/DKIM/DMARC) i čistoći liste. Opće mišljenje: Postmark i SES/Mailgun dobri, Brevo na dijeljenom IP-u zna imati lošiju reputaciju (ne potvrđeno, procjena).
- Direktan pristup web stranicama dobavljača u ovoj sesiji bio je blokiran (mrežna ograda); koristio sam samo sažetke pretrage. Prije registracije provjeriti službene cjenike.

## Izvori (provjereno 2026-12-08, putem pretrage weba)
- Brevo: https://www.brevo.com/free-smtp-server , https://www.brevo.com/pricing/transactional-email/see-all-features/ , https://www.brevo.com/fr/security , https://help.brevo.com/hc/en-us/articles/360001258744 , https://community.brevo.com/t/hosting-data-in-eu/3831
- Resend: https://resend.com/pricing.md , https://resend.com/security/gdpr , https://resend.com/docs/dashboard/domains/regions , https://resend.com/legal/dpa
- Mailgun: https://mailgun.com/pricing , https://www.usecarly.com/blog/mailgun-pricing/ , https://mailgun.com/gdpr
- Postmark: https://postmarkapp.com/pricing , https://postmarkapp.com/support/article/1218-gdpr-faq , https://postmarkapp.com/euprivacy
- SES: https://aws.amazon.com/ses/pricing/ , https://aws.amazon.com/about-aws/whats-new/2026/07/amazon-ses-pricing-plans/ , https://dev.to/mr_manushukla/amazon-ses-pricing-plans-in-2026-essentials-vs-pro-vs-enterprise-and-when-a-la-carte-still-wins-1ohg

## Koraci za Maria (Brevo)
1. Registracija na brevo.com s poslovnim mailom; popuniti podatke tvrtke (TECHNIQUE d.o.o.) i prihvatiti DPA (Account > Legal/GDPR).
2. SMTP & API > SMTP: generirati SMTP ključ (`SMTP_PASS`); `SMTP_USER` = login koji Brevo prikaže (obično e-mail računa/ID). Host `smtp-relay.brevo.com` (provjeriti u računu).
3. Senders, Domains > dodati domenu `liftelo.app`, pa u DNS-u (Cloudways/registrar) dodati zapise koje Brevo prikaže: Brevo code (TXT), DKIM (TXT ili CNAME), SPF (TXT, spojiti s postojećim SPF-om ako ga domena već ima; smije biti samo JEDAN SPF zapis), DMARC (TXT `_dmarc`, počni s `v=DMARC1; p=none; rua=mailto:<adresa za izvještaje>`, kasnije `quarantine`). Pričekati verifikaciju (do par sati).
4. Provjera: slanje test maila na vlastiti Gmail/Outlook i pregled "Show original" (SPF/DKIM/DMARC = pass); mail-tester.com.
5. Postaviti env varijable (na produkciji ručno kroz Cloudways/`.env`; na stagingu preko GitHub secrets `STAGING_ENV_<IME>` + `staging-env` workflow; vrijednosti nikad u repo):
   - `SMTP_HOST` = `smtp-relay.brevo.com`
   - `SMTP_PORT` = `587`
   - `SMTP_SECURE` = `false` (STARTTLS; za 465 `true`)
   - `SMTP_USER` = Brevo SMTP login
   - `SMTP_PASS` = Brevo SMTP ključ
   - `SMTP_FROM` = `Liftelo <noreply@liftelo.app>` (adresa na verificiranoj domeni)
   - `APP_URL` = `https://app.liftelo.app` (staging: `https://staging.liftelo.app`)
   - `EMAIL_WORKER_ENABLED` = `true`
6. Prvo na staging, test (pozivnica, reset lozinke), tek onda produkcija. Reply-To/stvarnu adresu podrške dodati posebno (noreply se ne čita).
7. Rezerva: isti postupak za Mailgun (EU regija, `smtp.eu.mailgun.org`, port 587) - pripremiti tek ako zatreba; zamjena je samo promjena env varijabli.

## Otvorena pitanja za Maria
- Je li "noreply@" prihvatljiv, ili želiš pravu adresu (npr. `info@liftelo.app`) kao Reply-To?
- Treba li ugovor (DPA) potpisati odmah (preporuka: da, prije produkcije, zbog GDPR-a i javne stranice privatnosti).
- Kad ćemo dosegnuti ~250 mailova/dan, prelazimo na plaćeni paket (alarm u outboxu).
