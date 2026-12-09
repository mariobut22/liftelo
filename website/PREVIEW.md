# Pregled sajta prije objave

Grana `website-redesign` (NE `develop`: push u `develop` s promjenom u `website/**` odmah objavljuje liftelo.app).

```
git fetch origin website-redesign && git checkout website-redesign
cd website && python3 -m http.server 8080
```
Otvori http://localhost:8080 (hrvatski) i http://localhost:8080/?lang=en (engleski; prekidač HR/EN gore desno pamti izbor u pregledniku).

Provjeri: tekstove i tvrdnje, cijene (149/299/649 EUR mjesečno bez PDV-a), slike (mobitel i računalo, HR i EN), gumb "Zatražite rani pristup" (otvara e-mail na adresu iz `CONTACT_EMAIL` u `site.js`).

Objava: tek kad Mario odobri, grana se spaja u `develop` (PR) i `website-deploy.yml` objavi sajt. Mape `tools/` i ova datoteka bit će objavljene s ostalim sadržajem (bezopasno, ali se mogu isključiti iz deploya).

Slike se ponovno generiraju iz stvarne aplikacije: vidi `website/README.md`.
