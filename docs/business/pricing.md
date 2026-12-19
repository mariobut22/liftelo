# Liftelo – cijene i planovi

Izvor: tablica `subscription_plans`. Odluke o cijenama donosi Mario; agent `business` samo predlaže. Zadnje ažuriranje: 2026-12-11 (novi cjenik IMPLEMENTIRAN u aplikaciji, vidi odjeljak "KONAČNI cjenik"; tablica odmah ispod je STARI cjenik 149/299/649, povijesni).

> **BETA (2026-12-19, odluka Marija):** cijene ispod su cjenik NAKON bete; tijekom bete su sve funkcije i limit dizala (najmanje 600) besplatni svima, nitko se ne naplaćuje ni zaključava (`BETA_MODE`, `docs/infrastructure.md` §36). Naplata počinje tek nakon najave najmanje 30 dana unaprijed.

| Plan (STARI, do 2026-12-11) | Šifra | Cijena (EUR / mjesec, **bez PDV-a**) | Admini | Serviseri | Dizala | Trial |
|---|---|---|---|---|---|---|
| Starter | `starter` | 149 | 1 | 2 | do 50 | 14 dana |
| Pro | `pro` | 299 | 2 | 5 | do 200 | 14 dana |
| Corporate | `corporate` | 649 | neograničeno | neograničeno | neograničeno | 14 dana |

- **Limit dizala (odluka 2026-12-01, Mario):** broje se samo dizala firme; lokacije (zgrade), RMS, intervencije, nalozi, projekti, vozila, PDF ostaju neograničeni. Postojeće firme iznad limita zadržavaju dizala ali ne mogu dodavati nova (grandfathering). Po firmi se može prepisati (`elevator_limit_override`, superadmin).
- **Viewer** se ne broji u limit i neograničen je (samo pregled).
- Naplata mjesečno preko Stripea; `stripe_price_id` još nije upisan ni za jedan plan.
- Limit se može povisiti/snižiti po firmi (`admin_limit_override`, `technician_limit_override`, `elevator_limit_override`; NULL = limit plana).
- Nova firma = Starter trial 14 dana. Nakon isteka triala bez plaćanja aplikacija je samo za pregled (admini ne unose, serviseri ne kreiraju RMS/intervencije).
- Staging stanje: Rijeka-dizalo d.o.o., Technique d.o.o. i Test tvrtka na Corporateu do 2026-12-02 (jednokratno, ne cjenik).
- **Odluka 2026-12-01 (Mario, varijanta A):** 149 / 299 / 649 € mjesečno **bez PDV-a** (u HR se dodaje PDV 25%: Starter 186,25 €). Limiti i trial 14 dana nepromijenjeni. Migracija `20261201_update_plan_prices_149_299_649.sql` (staging; produkcija s izdanjem). Stripe Price objekti moraju imati iste iznose uz `tax_behavior=exclusive`. Po osobi kad je paket pun: Starter ~50 €, Pro ~43 €. Razmatrano, NIJE uvedeno: osnivačka ponuda 99 €/mj prvih 12 mj za prvih 5-10 firmi, godišnji plan (2 mjeseca besplatno: 1.490 / 2.990 / 6.490 €), trial 30 dana.
- Povijesno (2026-11-02, Mario, varijanta C): varijanta C "agresivno": 79 / 179 / 399 € i trial 14 dana (obrazloženje i usporedba u `pricing-analysis.md`). Po osobi kad je paket pun: Starter ~26 €, Pro ~26 €, Corporate ~27 € na 15 ljudi. Ranije istog dana: 29 / 59 / 119 € i trial 7 dana.
- Povijesno: prije 2026-11-02 Starter je bio besplatan s 3 mjesta, a Pro 29 € s 10 mjesta (trial 14 dana).

## KONAČNI cjenik (odluka Marija 2026-12-09; IMPLEMENTIRANO u aplikaciji 2026-12-11, migracija `20261211_new_pricing_plans.sql`)
Povod: razgovor s firmom od 121 dizala (600 EUR previše, "do 50 dizala" nerealan; jedan serviser pokriva ~80-110 dizala), pregled konkurencije (UPLIO 49/149/299 USD, ostali bez javne cijene), lead liste (`leads-*.md`). Mario: "presjeći" - cijene se NE mijenjaju dok ne bude 10 pravih kupaca koji plaćaju; tada se pregledaju na temelju podataka. Povijest prijedloga: `pricing-proposal-2026-12.md`.

| Paket | Dizala | EUR/mj (bez PDV-a) |
|---|---|---|
| Start | do 100 | 39 |
| Standard | do 250 | 89 |
| Premium | do 600 | 179 |
| Enterprise | 600+ | od 299 (po dogovoru) |

Svi paketi: neograničeni korisnici i pregledavatelji, 14 dana probno bez kartice, godišnje plaćanje = 10 mjesečnih rata. **Nema osnivačke ponude / popusta** (odluka Marija). Godišnji RMS pregled (tablica po mjesecima) i RMS rokovi su u SVIM paketima.

**Podjela funkcija:**
- **Start:** jezgra: RMS, intervencije, radni nalozi, kvarovi, potpisi, PDF s logom firme, offline + PWA aplikacija na mobitelu, uvoz iz Excela, RMS rokovi, godišnji RMS pregled, pretraga, hr/en. NE sadrži: servisnu knjižicu dizala (godišnji pregled s odbrojavanjem dana i obavijesti, aparati za gašenje i rokovi, vanredni pregledi, zamijenjeni dijelovi) ni jamstva.
- **Standard (+):** servisna knjižica i jamstva, ponavljajući radni nalozi i kalendar, push obavijesti.
- **Premium (+):** javna stranica za upravitelja zgrade (share link) s logom firme, revizijski dnevnik (ekran "povijest radnji" za admina; zapis u pozadini već postoji) i detaljnije uloge (planirano, nije izgrađeno), prioritetna podrška, rani pristup novim funkcijama (beta) i utjecaj na prioritete. Buduće funkcije samo u višim paketima: mjesečni izvještaj upravitelju, analitika kvarova, rezervni dijelovi.
- **Enterprise (+):** više poslovnica, API i izvoz, besplatno uvođenje s uvozom podataka, izravan kontakt.
- **Izbačeno/odgođeno:** vlastiti PDF predložak, Slack obavijesti za klijente (danas samo Marijin interni Slack s hardkodiranim webhookovima, rizik tajni u kodu), vlastita domena. White-label (brend + domena na našoj platformi) je ideja za budućnost, tek kad se pojavi platežna firma; strogo standardan paket, bez posebnih funkcija. Model "jednokratna prodaja + posebne izmjene" odbačen.
- **Implementacija (2026-12-11, gotovo):** plan-kodovi `start`, `standard`, `premium`, `enterprise` (migracija `20261211_new_pricing_plans.sql`, produkcijski paket `docs/production-migrations-2026-12i.sql`, workflow opcija `release_2026_12i`); limit dizala 100 / 250 / 600 / neograničeno (`elevator_limit`); korisnici i pregledavatelji neograničeni (`admin_limit`/`technician_limit` NULL); feature flagovi po paketu u kodu (`backend/utils/planFeatures.js`, `docs/infrastructure.md` §35): servisna knjižica, jamstva, ponavljajući nalozi + kalendar i push od Standarda, share link od Premiuma; trial = sve funkcije; Enterprise nije self-serve ("Kontaktirajte nas", `price_cents` 29900 samo informativno); godišnje plaćanje = 10 x mjesečno (zasebni Stripe price ID `stripe_price_id_yearly`). Stari planovi starter/pro/corporate su neaktivni, pretplate premještene starter->start, pro->standard, corporate->enterprise. **Još nije izgrađeno:** ekran revizijskog dnevnika, detaljne uloge, prioritetna podrška, beta pristup, mjesečni izvještaj upravitelju, analitika kvarova, rezervni dijelovi (Premium, samo opis); Stripe proizvodi/cijene još nisu kreirani (koraci: infrastructure §12). Web i brošura prate cijene ručno (drugi agent).
