# Liftelo javni sajt (/website)

Jednostranični statički sajt za `liftelo.app` (HR + EN): bez frameworka, builda, backenda, kolačića i vanjskih zahtjeva.

- `index.html` (sadržaj; HR u markupu, EN u atributima `data-en`, `data-en-alt`, `data-en-aria`), `site.css`, `site.js` (prekidač jezika, mailto CTA, strelice galerije), `favicon.svg`, `fonts/` (Inter), `img/` (WebP snimke ekrana + `og.jpg`), `robots.txt`, `sitemap.xml`.
- **Kontakt e-mail:** konstanta `CONTACT_EMAIL` na vrhu `site.js` (trenutno placeholder `info@liftelo.app`). Svi gumbi "Zatražite rani pristup" su `mailto:`.
- **Cijene** u `index.html` (sekcija Planovi) moraju odgovarati `docs/business/pricing.md`.
- Lokalni pregled: `cd website && python3 -m http.server 8080` (vidi `PREVIEW.md`).

## Snimke ekrana (iz prave aplikacije)
`tools/screenshots.cjs` pokreće pravi frontend (vite) protiv mock API-ja `frontend/scripts/mobile-check/mock.cjs`; odgovore preoblikuje u izmišljene demo podatke (nema pravih osoba/tvrtki/e-mailova) i prevodi tekstove za EN. Ne mijenja ponašanje aplikacije.
```
cd frontend && npx vite --port 5731 --strictPort &          # treba node_modules (npm ci)
cd website/tools && NODE_PATH=$(npm root -g) node screenshots.cjs /tmp/liftelo-raw     # ONLY=phone-home LANGS=hr za dio
python3 optimize-images.py /tmp/liftelo-raw ../img          # PNG -> WebP (mobitel 585 px, računalo 1600 px)
NODE_PATH=$(npm root -g) node og-image.cjs                  # img/og.jpg 1200x630
NODE_PATH=$(npm root -g) node site-shots.cjs /tmp/site      # full-page snimke sajta, zahtjevi, overflow
```
Nakon promjene izgleda aplikacije ponovi i izbaci nekorištene `*-rms-new.webp`.
