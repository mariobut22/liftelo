# Liftelo javni sajt (/website)

Jednostranični statički sajt za `liftelo.app` (HR + EN): bez frameworka, builda, backenda, kolačića i vanjskih zahtjeva.

- `index.html` (sadržaj; HR u markupu, EN u atributima `data-en`, `data-en-alt`, `data-en-aria`), `site.css`, `site.js` (prekidač jezika, mailto CTA, strelice galerije), `favicon.svg`, `fonts/` (Inter), `img/` (5 WebP snimki ekrana po jeziku + `og.jpg`), `robots.txt`, `sitemap.xml`.
- **CTA (jedno mjesto):** blok "CTA CONTROL BLOCK" na vrhu `site.js`. Svi primarni gumbi (zaglavlje, hero, planovi, završni pojas) čitaju ga. Sada `CTA_MODE = 'signup'` = "Započnite 14 dana besplatno" -> app.liftelo.app/register (stari "Zatražite rani pristup" -> `mailto:` na `CONTACT_EMAIL` (placeholder `info@liftelo.app`, Mario potvrđuje). Kad se otvori javna prijava: promijeni JEDNU liniju u `var CTA_MODE = 'signup';` -> "Započnite 14 dana besplatno" -> https://app.liftelo.app/register (bilješke o "javna prijava još nije otvorena" i mail-link se tada sami skrivaju).
- **Cijene** u `index.html` (sekcija Planovi) moraju odgovarati `docs/business/pricing.md`.
- Lokalni pregled: `cd website && python3 -m http.server 8080` (vidi `PREVIEW.md`).

## Snimke ekrana (iz prave aplikacije)
`tools/screenshots.cjs` pokreće pravi frontend (vite) protiv mock API-ja `frontend/scripts/mobile-check/mock.cjs`; odgovore preoblikuje u izmišljene demo podatke (nema pravih osoba/tvrtki/e-mailova) i prevodi tekstove za EN. Ne mijenja ponašanje aplikacije.
```
cd frontend && npx vite --port 5731 --strictPort &          # treba node_modules (npm ci)
cd website/tools && NODE_PATH=$(npm root -g) node screenshots.cjs /tmp/liftelo-raw     # ONLY=phone-home LANGS=hr za dio
python3 optimize-images.py /tmp/liftelo-raw ../img          # PNG -> WebP (proširi rubove za zrak oko teksta; mobitel 560 px, računalo 1600 px)
NODE_PATH=$(npm root -g) node og-image.cjs                  # img/og.jpg 1200x630
NODE_PATH=$(npm root -g) node site-shots.cjs /tmp/site      # full-page snimke sajta, zahtjevi, overflow
```
Snimke: phone-home (greeting se u skripti mijenja u 'Dobro jutro'/'Good morning'), phone-qr, phone-location, phone-report, desk-home; bez osobnih imena (Administrator, Serviser 1...).
