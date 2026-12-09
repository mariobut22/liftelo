# Liftelo – cijene i planovi

Izvor: tablica `subscription_plans` (staging). Odluke o cijenama donosi Mario; agent `business` samo predlaže. Zadnje ažuriranje: 2026-12-01 (nove cijene).

| Plan | Šifra | Cijena (EUR / mjesec, **bez PDV-a**) | Admini | Serviseri | Dizala | Trial |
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

## NACRT novog cjenika i podjele funkcija (2026-12-09, Mario: "pricing je dobar", NIJE implementirano)
Povod: razgovor s firmom od 121 dizala (600 EUR previše, Starter "do 50 dizala" nerealan; jedan serviser pokriva ~80-110 dizala), pregled konkurencije (UPLIO 49/149/299 USD, ostali bez javne cijene). Detalji: `pricing-proposal-2026-12.md`. Cijene i dalje samo uz Marijinu odluku; brojke ispod su prijedlog.

| Paket | Dizala | EUR/mj (bez PDV-a) |
|---|---|---|
| Mali | do 100 | 39 |
| Srednji | do 250 | 89 |
| Veliki | do 600 | 179 |
| Enterprise | 600+ | od 299, po dogovoru |

Svi: neograničeni korisnici, PDF s logom firme, 14 dana probno, godišnje = 10 mjesečnih rata. Osnivačka ponuda prvih 5-10 firmi (npr. 49 EUR umjesto 89 EUR za 121 dizalo, zaključano 24 mj.); za jednu veliku firmu moguć 60-dnevni pilot za referencu.

**Podjela funkcija (odluka Marija):**
- **Mali NE sadrži:** servisnu knjižicu dizala (`elevator_records`): godišnji pregled s odbrojavanjem dana i obavijesti 30 dana prije isteka, aparate za gašenje i njihove rokove, vanredne preglede, zamijenjene dijelove; jamstva (warranties). RMS, intervencije, radni nalozi, kvarovi, potpisi, PDF, offline, uvoz iz Excela i RMS rokovi (kraj mjeseca) ostaju u svim paketima.
- **Srednji dodaje:** servisnu knjižicu + jamstva, ponavljajuće radne naloge i kalendar, godišnji RMS pregled, push obavijesti.
- **Veliki dodaje:** javnu stranicu za upravitelja (share link), detaljnije uloge + revizijski dnevnik, Slack obavijesti, prioritetnu podršku.
- **Enterprise dodaje:** više poslovnica, API i izvoz, vlastiti PDF predložak i brend portala, pomoć pri uvođenju, dogovorena podrška.
- Ideje koje još ne postoje: mjesečni mail upravitelju, analitika kvarova, rezervni dijelovi/zalihe, ponude i računi, hitna služba.
- Implementacija (kasnije): feature flagovi po planu + limit dizala po planu (`elevator_limit`); postojećim firmama ništa ne zaključavati naknadno.
