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
