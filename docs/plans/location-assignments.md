# Dodjela lokacija serviserima / Location assignments (plan, 2026-12-09)

Mario: "Admin dodijeli lokacije (i tako dizala) pojedinom serviseru; RMS koji su na redu svijetle tom serviseru kao NJEGOV posao. Ostali imaju druge lokacije."

## Odluke dizajna
- Jedinica dodjele = LOKACIJA (RMS je po lokaciji, dizala nasljeđuju). Jedan aktivni odgovorni po lokaciji; nedodijeljena lokacija radi kao danas (puna povratna kompatibilnost).
- Odgovorni: aktivni članovi firme s ulogom admin ili technician. Viewer ne.
- NIŠTA se ne blokira: drugi serviser smije napraviti RMS za tuđu lokaciju (zamjena/bolovanje). Samo isticanje i prioritet.
- Tablica `location_assignments` (INSERT-only povijest: preraspodjela = završi aktivni red `ended_at` + novi red, nikad DELETE). Jedan aktivni red po lokaciji: kod u transakciji (zaključa `locations` red FOR UPDATE) + generirani stupac `active_location_key` s UNIQUE ključem (NULL kad je red završen; MySQL 8.4 i MariaDB 10.5+ ga podržavaju).
- Bez migracije aplikacija radi (`hasLocationAssignmentsTable`, cache 60 s): značajka skrivena, endpointi 503 `assignments_unavailable`.
- Neaktivan/uklonjen/onemogućen odgovorni se u odgovorima tretira kao nedodijeljen; admin vidi upozorenje (broj lokacija "dodijeljeno neaktivnom korisniku").
- Obavijest: odgovorni serviser dobiva 1 in-app obavijest po mjesecu po dodjeli kad nešto njegovo nedostaje (<= 5 dana do kraja mjeseca ili već kasni); tip `rms_deadline_assigned`, idempotentno po (korisnik, tip, link `/dashboard/rms-overview?deadline=YYYY-MM&mine=1`). Bez e-maila.
- UI: profil lokacije (select odgovornog, admin), ekran "Raspored" `/dashboard/assignments` (admin; grupna dodjela), popis lokacija (značka + filter Moje/Sve/Nedodijeljene), Home kartica "Moji RMS-ovi", RMS pregled (istaknute moje), forma za RMS (moje lokacije prve).
- Planovi: NE vežemo uz plan (cijena čeka odluku); kandidat za Standard+.

## Otvorena pitanja za Maria
1. Treba li dozvoliti više odgovornih po lokaciji (glavni + zamjena)? Zasad jedan.
2. Treba li serviser vidjeti SAMO svoje lokacije (stroga podjela)? Zasad ne, samo istaknuto.
3. Plan: Standard+ ili svi?
4. Treba li obavijest i adminu kad se dodjela mijenja / serviser dobiva obavijest kad ga se doda?
