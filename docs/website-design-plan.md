# Liftelo javni sajt – plan dizajna (web-designer, 2026-12-07, grana `website-polish`)

Cilj: bolji izgled i hijerarhija poziva na akciju, bez promjene sadržaja i cijena. Ostaje: Inter (odluka u `docs/marketing/brand.md`), omjer h1/podnaslov, crno/bijelo/zinc paleta. Novo: jedna "signalna" žuta samo za primarni gumb.

## Boje
| Naziv | Hex | Uloga |
|---|---|---|
| Tinta | `#18181b` | naslovi, okvir gumba, tamna kolona Pro, završni pojas |
| Okno (siva) | `#52525b` | tekst odlomaka (kontrast 7.7:1 na bijelom) |
| Beton | `#f4f4f5` | pozornica s mobitelom, pozadina ekrana, chipovi |
| Žuta poziva | `#ffc800` | SAMO primarni poziv na akciju (gumb) i fokus; boja sigurnosnih oznaka u strojarnici i tipke poziva u kabini |
| Linija | `#d4d4d8` | razdjelnice koje nešto znače (stupci planova, popis koraka) |

Pozadina `#ffffff`, tekst `#0f172a` (brand).

## Tipografija
- **Inter** (self-host, 400/600/700): brand odluka i ujedno logotip (Inter Bold). Osobnost nosi tretman, ne druga obitelj: čvrst 700 naslov s negativnim razmakom (-0.03em) uz lagani 400 tekst; cijene velike s `tabular-nums`.
- Ljestvica (rem): 0.8125 sitno, 0.9375 sekundarno, 1.0625 tekst, 1.25 podnaslov, h3 1.1875, h2 `clamp(1.875, 4.6vw, 2.875)`, h1 `clamp(2.5, 9vw, 4.5)` (brand), cijena 3.25.
- Duljina retka max ~62 znaka, tekst line-height 1.6, naslovi 1.05–1.15.
- Nema "eyebrow" oznaka velikim slovima.

## Koncept rasporeda
Jedna stranica lijevo poravnata na istoj liniji (centriran je samo završni poziv): naslov "Servis dizala bez papira." lijevo, mobitel na betonskoj pozornici desno; ispod se stranica čita kao servisna knjižica, rubrika po rubrika, bez kartica i sjena.

```
MOBITEL                       RAČUNALO
[logo   HR|EN  (CTA)]         [logo  nav...        HR|EN (CTA)]
Za firme...                   Za firme...            +----------+
Servis dizala                 Servis dizala          | beton    |
bez papira.                   bez papira.            |  [phone] |
podnaslov                     podnaslov              +----------+
[ ZATRAŽITE RANI PRISTUP ]    [CTA]  Kako radi
Kako radi (poveznica)
+---------+
| [phone] | (beton)
+---------+
--- Zašto: 3 stupca bez kartica (precrtano staro, novo ispod)
--- Kako radi: okomita linija s 1-2-3 (stvarni slijed)
--- Aplikacija: ekrani (rail na mobitelu)
--- Planovi: jedna ploča, 3 stupca s razdjelnicama, Pro tamna
--- Pitanja
=== završni tamni pojas + CTA
```

## Načela
1. Jedan primarni poziv (žuti gumb s tintom, `CTA_MODE`), sekundarni samo poveznica/obrub; ponavlja se u zaglavlju, heroju, planovima (Pro žuti, ostali obrub), završnom pojasu.
2. Odvažnost na jednom mjestu: hero (veliki naslov + mobitel na betonu + jedini pokret: mobitel se pojavi jednom pri učitavanju).
3. Strukturni elementi nose informaciju: razdjelnice planova, okomita linija koraka (slijed), precrtani "stari" problem.
4. Bez kartica sa sjenama, gradijenata, mrežice, brojčanih oznaka osim koraka, strelica na gumbima, reveal-animacija po sekcijama.
5. Pristupačnost: fokus 3px tinta + žuta, kontrast >= 4.5:1, `prefers-reduced-motion`, ciljevi dodira >= 44 px.

## Revizija plana (provjera protiv zadatka)
- Prvo: žuti hero-panel i žuti završni pojas. Generički i previše žuto. Sada žuta ostaje samo na gumbu (znači "ovdje kliknite"), pozornica je beton-siva.
- Prvo: kartice za prednosti i korake ("SaaS komplet"). Zamijenjeno stupcima bez okvira i okomitim slijedom koraka.
- Prvo: druga obitelj fonta za naslove. Odbačeno: brand i logotip su Inter; težina i razmak daju osobnost.
- Uklonjeno kao ukras: pozadinska mrežica, radial sjaj, strelice, hover podizanje, reveal po sekciji, "pill" oznaka, eyebrow oznake.
