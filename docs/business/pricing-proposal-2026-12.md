# Prijedlog cjenika 2026-12 (business) – za odluku Marija

Datum: 2026-12-09. **Ovo je PRIJEDLOG; cijene i limiti su Marijeva odluka. Ništa u kodu, Stripeu, sajtu ni brošuri nije promijenjeno.** Trenutno stanje: `pricing.md` (149 / 299 / 649 €, limiti dizala 50 / 200 / neograničeno).

## 0. Preporuka (5 redaka)
1. Odustati od 149/299/649 prije prvih kupaca; jedna točka podataka (121 dizalo, "20-25 €") je slaba, ali pokazuje da je sidro krivo (Excel/papir, ne CMMS).
2. Cijena po **dizalu s minimumom i gornjom granicom** (hibrid C), ne po serviseru: dizalo je ono što firma i naplaćuje klijentu, a serviseri su 1-9 ljudi pa bi cijena po osobi kažnjavala baš mali tim.
3. Brojke: **29 € do 50 dizala, +0,40 € po dizalu iznad 50, strop 249 €**; neograničeni korisnici i viewer-i. Za firmu od 121 dizala = 57 €/mj.
4. Uvođenje najprije kao **4 stepenice** (do 50: 29 €, do 150: 59 €, do 400: 129 €, više: 249 €) jer postojeći kod već zna limit dizala po planu; formula po dizalu kasnije.
5. Osnivačka ponuda: prvih 10 firmi ~1/3 jeftinije, zaključano 24 mjeseca. Prije fiksiranja pitati još 5 firmi (pitanja u §4).

## 1. Dijagnoza: zašto sadašnji planovi ne pašu
- **Limiti ne odgovaraju stvarnim firmama.** Pravilo struke: 1 serviser = 80-110 dizala, tipična firma 2-5 ljudi = otprilike 160-550 dizala, veće u Rijeci 600-900. Starter "do 50 dizala" stane manje od jednog servisera (podatak od kupca, jedna točka). Pro (200) i Corporate (649 €) su u praksi jedini za realnu firmu, a to je 299-649 €.
- **Limit po osobi (1/2 admina, 2/5 servisera) je u krivoj mjeri:** firma od 121 dizala ima 1-2 servisera, dakle "stane" u Starter po ljudima, ali ne po dizalima; dva limita zbunjuju.
- **Sidro cijene je krivo.** Kupac ne uspoređuje s drugim CMMS-om nego s Excelom (0 €), online knjigovodstvom (~20 €/mj) i aplikacijom po narudžbi (~5.000 € jednokratno; izvor: Mario, razgovor, jedna firma). 600 € za njega = pola plaće servisera. Čak i Marijin 1 €/dizalo daje njemu 121 €, otprilike 5x više od njegovih 20-25 €.
- **Oprez:** izjava "platio bih 20-25 €" je tipično otvorena ponuda u pregovoru, a ne gornja granica; jedan razgovor nije tržište. Ali smjer (cijena mora biti desetinka od 149-649 €) je vjerojatno točan.
- Za usporedbu: 5.000 € jednokratno kroz 5 godina = ~83 €/mj (aritmetika, ne tržišni podatak). To je gornja realna granica za 121 dizalo, ne ciljna cijena.

## 2. Tri modela (cijene mjesečno, bez PDV-a)

Pretpostavka za broj servisera po veličini firme (pravilo 80-110/serviseru, ilustracija): 40 dizala = 1; 121 = 2; 300 = 3; 900 = 9.

### Model A – po dizalu (Marijina ideja)
- **1,00 € po dizalu/mj, minimum 29 €, strop 249 €.** Korisnici (admin, serviser, viewer) neograničeni.

| Dizala | Servisera | Cijena | Usporedba s 20-25 € |
|---|---|---|---|
| 40 | 1 | 40 € (min 29) | 1,6-2x |
| 121 | 2 | 121 € | ~5-6x |
| 300 | 3 | 249 € (strop; bez stropa 300) | ~10-12x |
| 900 | 9 | 249 € (bez stropa 900) | ~10-12x |

- **Plusevi:** najjednostavnije objasniti ("1 € po dizalu"); naplata raste s vrijednošću; nema kažnjavanja za dodatnog servisera ili viewera.
- **Minusi:** 121 € za tipičnu firmu je daleko od njegovog sidra; firma "skriva" dizala (ne unosi sva) da plati manje; promjenjiv račun.
- **Viewer / klijenti:** besplatni, ne broje se (kao sada). **Eskalatori:** broje se kao dizala (odluka 2026-12-07), ostaje.
- **Free/trial:** trial 14 dana (preporuka: produžiti ručno na 30 dana na zahtjev); bez trajnog free tiera.
- **Godišnje:** 2 mjeseca besplatno (10 x mjesečno). **Osnivačka:** prvih 10 firmi 0,70 €/dizalo, min 20, zaključano 24 mj.
- **Implementacija:** **srednje-visoka.** Treba Stripe subscription s `quantity` = broj dizala (ili graduated tiers) i sinkronizaciju količine pri dodavanju/brisanju/uvozu dizala (`utils/elevatorLimits.js` već broji dizala), plus proration pravila.

### Model B – po serviseru (sjedalu), velikodušan limit dizala
- **29 € po serviseru/mj**, admini i viewer-i neograničeni, **limit dizala 150 po serviseru** (zajednički pool, npr. 2 servisera = 300 dizala).

| Dizala | Servisera | Cijena | Usporedba s 20-25 € |
|---|---|---|---|
| 40 | 1 | 29 € | 1,2-1,5x |
| 121 | 2 | 58 € | 2,3-2,9x |
| 300 | 3 | 87 € | 3,5-4x |
| 900 | 9 | 261 € | ~10-13x |

- **Plusevi:** najbliže usporedivim alatima (~25 € po osobi po `pricing-analysis.md`); predvidivo; nema stalnog brojanja dizala; najjeftinije za firmu od 121 dizala.
- **Minusi:** kažnjava rast tima, a vrijednost je u dizalima; poticaj da više ljudi dijeli jedan račun (jedna prijava, više servisera na terenu), što kvari potpise i revizijski trag; veliki limit po osobi čini broj dizala u praksi beskonačnim.
- **Viewer / klijenti:** besplatni. **Eskalatori:** broje se u pool, rijetko bitno. **Free/trial:** kao A.
- **Godišnje:** 2 mjeseca besplatno. **Osnivačka:** prvih 10 firmi 19 €/serviseru, zaključano 24 mj.
- **Implementacija:** **srednja.** Sjedala već postoje (`technician_limit`, `checkRoleCapacity`); treba Stripe `quantity` = broj servisera usklađen s pozivnicama/uklanjanjem + promijeniti `elevator_limit` u pool po serviseru. Nema potrebe brojati dizala za naplatu.

### Model C – hibrid (preporučeno)
- **Osnovica 29 €/mj uključuje 50 dizala, zatim 0,40 € po dizalu, strop 249 € (strop dosegnut na 600 dizala).** Korisnici i viewer-i neograničeni.

| Dizala | Servisera | Cijena | Po serviseru | Usporedba s 20-25 € |
|---|---|---|---|---|
| 40 | 1 | 29 € | 29 € | 1,2-1,5x |
| 121 | 2 | 57 € (29 + 71 x 0,40 = 57,40) | ~29 € | 2,3-2,9x |
| 300 | 3 | 129 € (29 + 250 x 0,40) | 43 € | ~5-6x |
| 900 | 9 | 249 € (bez stropa 369) | ~28 € | ~10-12x |

- **Plusevi:** mala firma plaća gotovo benchmark; srednja ~2,5x; velika plaća razmjerno rastu, ali ima strop (predvidivo, jeftinije od 649 €); ispada oko 28-29 € po serviseru za 121 i 900 dizala, dakle ne kosi se s "po osobi" usporedbom; vrijednost raste s dizalima.
- **Minusi:** dva broja za objasniti; i dalje 2,5x od izjave jednog kupca; strop ostavlja novac na stolu kod 600+ dizala (može se povisiti kasnije za nove kupce, teže spuštati).
- **Viewer / klijenti:** besplatni. **Eskalatori:** broje se kao dizala (nema promjene pravila).
- **Free/trial:** trial 14 dana (+ ručno produženje); trajni free tier NE preporučujem (vidi rizike), ali je moguć "do 10 dizala besplatno" kao akvizicijski potez ako se pokaže da ulaz koči.
- **Godišnje:** 2 mjeseca besplatno (121 dizalo: 574 €/god. umjesto 689 €). **Osnivačka (prvih 10 firmi, zaključano 24 mj.):** osnovica 19 €, 0,30 € po dizalu iznad 50, strop 199 € -> 40 dizala 19 €; 121 dizalo 40 €; 300 dizala 94 €; 900 dizala 199 €.
- **Implementacija:**
  - **C-stepenice (preporučeni prvi korak): niska-srednja.** 4 plana po veličini: do 50 = 29 €, do 150 = 59 €, do 400 = 129 €, više = 249 € (po firmi: 40 -> 29; 121 -> 59; 300 -> 129; 900 -> 249). Koristi postojeće `elevator_limit` + planove u `subscription_plans`; korisnički limiti postaju neograničeni (NULL); Stripe = 4 fiksne cijene; nadogradnja kad firma udari limit (već postoji 409 `elevator_limit_reached`). Nedostatak: skok između stepenica.
  - **C-formula (točna po dizalu): visoka.** Stripe graduated tiers (do 50 fiksno 29 €; 51-600 po 0,40 €; iznad 0 €) + `quantity` sinkroniziran pri svakoj promjeni broja dizala.

## 3. Aritmetika isplativosti (SAMO pretpostavke)

**Činjenice (izvor):** u lead listama je ukupno 6 firmi u Rijeci i okolici (`leads-rijeka.md`), 11 neovisnih održavatelja u Zagrebu (`leads-zagreb.md`) i do 8 redaka u Splitu (`leads-split.md`), dakle **do ~25 kandidata u tri grada, nepotvrđeno** (podaci iz sažetaka pretrage, ne provjereni na izvoru). **Veličina nacionalnog tržišta je NEPOZNATA i treba je provjeriti** (registar/Sudreg, udruga održavatelja, DZS po NKD 43.29/33.12).
Poslužitelj i e-mail su mali trošak (Brevo besplatno do ~9.000 mailova/mj prema `email-provider.md`; cijenu poslužitelja nemam u dokumentaciji, treba je upisati iz stvarnog računa; Stripe provizija: provjeriti aktualnu). **Glavni trošak je Marijino vrijeme** (podrška, uvođenje, razvoj), ne infrastruktura.

Ilustracija, formula `prihod = N firmi x prosječni račun` (N i račun su PRETPOSTAVKE, ne podaci):

| Prosječni račun (pretpostavka) | N = 10 | N = 25 | N = 50 |
|---|---|---|---|
| 29 € (mala firma, model C) | 290 €/mj | 725 €/mj | 1.450 €/mj |
| 57 € (firma od 121 dizala, model C) | 570 €/mj | 1.425 €/mj | 2.850 €/mj |
| 129 € (300 dizala, model C) | 1.290 €/mj | 3.225 €/mj | 6.450 €/mj |
| 149 € (današnji Starter) | 1.490 €/mj | 3.725 €/mj | 7.450 €/mj |

- "Ako je cilj X €/mj": potrebno N = X / prosječni račun. Primjer s pretpostavljenim ciljem 1.500 €/mj: ~26 firmi po 57 €, ~12 firmi po 129 €, ~10 po 149 €. Broj firmi na 57 € je realno **veći od onoga što tri istražena grada mogu dati** (do ~25 kandidata, od kojih dio neće kupiti) pa je cijena po prosječnoj firmi preniska za sam Liftelo kao posao ako je tržište samo HR; to je argument za (a) strop viši za velike, (b) dodatne module kasnije, (c) susjedna tržišta (BiH, SI, RS), sve nepotvrđeno.
- Svaka stavka troška se unosi tek kad je stvarna; do tada break-even = fiksni trošak F / prosječni račun, gdje je F Marijin izbor (pretpostavka, ne podatak).

## 4. Preporuka i validacija
**Preporuka: model C, lansirati kao 4 stepenice (29 / 59 / 129 / 249 €), neograničeni korisnici i viewer-i, osnivačka ponuda 19 € osnovica (prvih 10 firmi, 24 mj.), godišnje 10 x mjesečno.**
Razlog: (1) dizalo je mjera vrijednosti i već je limit u kodu; (2) mala firma ulazi blizu benchmarka, a velika plaća više ali manje od 649 €; (3) po serviseru ispada ~28 €, usporedivo s alatima po osobi; (4) niska-srednja izvedba (nema brojanja za naplatu). Model B je najjeftiniji za tipičnu firmu i najlakši za objasniti "po osobi", ali nagrađuje dijeljenje računa. Model A po 1 € je previsok za sidro koje je kupac rekao, osim uz niži iznos (npr. 0,50 €).

**3 pitanja za još 5 firmi (različite veličine):**
1. "Koliko dizala i koliko servisera imate i koliko danas trošite vremena i novca na papire/Excel/izvještaje mjesečno?" (da se vrijednost računa u satima, ne u uspoređivanju s knjigovodstvom).
2. "Koji iznos mjesečno biste smatrali povoljnim, a koji već preskupim za Vašu veličinu (EUR)?" (dvije brojke, ne jedna; Van Westendorp u malom).
3. "Što Vam je prirodnije: cijena po dizalu ili po serviseru, i bi li Vam smetalo da račun raste kad dodate dizala?" (+ bonus: biste li platili godišnje unaprijed uz 2 mjeseca besplatno?)

**Rizici:**
- **Preniska cijena signalizira nisku vrijednost** (dokumentacija za inspekciju, servisna knjižica, potpisi, QR); ako sva tvrtka plaća ~30-60 €, ne pokriva podršku.
- **Kanibalizacija / cijena zaključana:** osnivačka ponuda 24 mj. i stepenice vežu prihod uz nisku razinu; spuštanje je lako, dizanje teško (isti argument kao odluka 2026-11-02).
- **Podrška:** mali kupci s malim računom traže jednako podrške; treba samoposluživanje (vodič, uvoz iz Excela već postoji) i granicu "bez telefona".
- **Podatak je jedna firma:** moguće da je to samo pregovaračka pozicija ili da su drugi spremni platiti više (veliki u Rijeci s 600-900 dizala).
- **Skrivanje dizala** (A, C): firma ne unosi sva dizala; ublažiti jer su dizala i temelj za nadzor/rokove.

## 5. Što se mijenja ako Mario odabere (samo popis)
- [ ] Odluka u `docs/decisions.md` + `docs/business/pricing.md` (nova tablica, povijest).
- [ ] Baza: nova migracija `subscription_plans` (4 plana / cijene / `elevator_limit`, korisnički limiti NULL); postojeći kupci grandfathered; staging pa produkcija ručno.
- [ ] Kod: eventualno nazivi planova i prikaz limita u Billing UI-u i `GET /api/billing/plans`; i18n hr/en; (samo za C-formulu / A: sinkronizacija `quantity` u Stripeu).
- [ ] Stripe: nove Price (neto, `tax_behavior=exclusive`), upis `stripe_price_id`, test checkouta na stagingu; PDV 25% za HR.
- [ ] Osnivačka ponuda: Stripe kupon/zasebna cijena + evidencija prvih 10 firmi + rok zaključavanja.
- [ ] Sajt (`website/`): cjenik, FAQ, "bez PDV-a", osnivačka ponuda; brošura (PDF) i prezentacije.
- [ ] Dokumentacija: `docs/infrastructure.md` §10 i §12, `docs/roadmap.md`, `docs/project-status.md`, changelog.
- [ ] Komunikacija postojećim probnim firmama (Rijeka-dizalo na Corporateu na stagingu je jednokratno).
