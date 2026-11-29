/* Liftelo public site: language switch, CTA mailto, gallery arrows. No cookies, no network calls, no tracking. */
(function () {
  'use strict';

  // >>> CONTACT EMAIL used by every "Request early access" button (placeholder, Mario must confirm). <<<
  var CONTACT_EMAIL = 'info@liftelo.app';

  var STORE_KEY = 'liftelo_site_lang'; // remembers the chosen language in this browser only (localStorage, no cookie)
  var d = document, root = d.documentElement;
  var META = {
    hr: { title: 'Liftelo – aplikacija za održavanje dizala', desc: 'Liftelo je aplikacija za firme koje održavaju dizala: RMS servisi, intervencije, radni nalozi, kvarovi i PDF izvještaji s potpisom na jednom mjestu – s mobitela, bez papira.', ogd: 'RMS servisi, intervencije, radni nalozi, kvarovi i PDF izvještaji s potpisom na jednom mjestu – s mobitela, bez papira.', locale: 'hr_HR', alt: 'en_US', subject: 'Rani pristup Liftelu', body: 'Dobar dan,\n\nzanima nas rani pristup Liftelu.\n\nTvrtka:\nBroj servisera:\n' },
    en: { title: 'Liftelo – elevator maintenance app', desc: 'Liftelo is an app for companies that maintain elevators: RMS service visits, interventions, work orders, faults and signed PDF reports in one place, from your phone, without paper.', ogd: 'RMS service visits, interventions, work orders, faults and signed PDF reports in one place, from your phone, without paper.', locale: 'en_US', alt: 'hr_HR', subject: 'Early access to Liftelo', body: 'Hello,\n\nwe would like early access to Liftelo.\n\nCompany:\nNumber of technicians:\n' }
  };

  function setMeta(sel, attr, val) { var el = d.querySelector(sel); if (el) el.setAttribute(attr, val); }
  function each(list, fn) { for (var i = 0; i < list.length; i++) fn(list[i]); }

  // remember the original (Croatian) text once, so we can switch back
  each(d.querySelectorAll('[data-en]'), function (el) {
    el.setAttribute('data-hr', el.hasAttribute('data-html') ? el.innerHTML : el.textContent);
  });
  each(d.querySelectorAll('[data-en-alt]'), function (el) { el.setAttribute('data-hr-alt', el.getAttribute('alt')); });
  each(d.querySelectorAll('[data-en-aria]'), function (el) { el.setAttribute('data-hr-aria', el.getAttribute('aria-label')); });

  function setLang(l, save) {
    if (l !== 'en') l = 'hr';
    root.lang = l;
    each(d.querySelectorAll('[data-en]'), function (el) {
      var v = el.getAttribute(l === 'en' ? 'data-en' : 'data-hr');
      if (el.hasAttribute('data-html')) el.innerHTML = v; else el.textContent = v;
    });
    each(d.querySelectorAll('[data-en-alt]'), function (el) { el.setAttribute('alt', el.getAttribute(l === 'en' ? 'data-en-alt' : 'data-hr-alt')); });
    each(d.querySelectorAll('[data-en-aria]'), function (el) { el.setAttribute('aria-label', el.getAttribute(l === 'en' ? 'data-en-aria' : 'data-hr-aria')); });
    each(d.querySelectorAll('img[data-shot]'), function (img) {
      var want = 'img/' + l + '-' + img.getAttribute('data-shot') + '.webp';
      if (img.getAttribute('src') !== want) img.setAttribute('src', want);
    });
    each(d.querySelectorAll('[data-set]'), function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-set') === l ? 'true' : 'false'); });
    var m = META[l];
    d.title = m.title;
    setMeta('meta[name=description]', 'content', m.desc);
    setMeta('meta[property="og:title"]', 'content', m.title);
    setMeta('meta[name="twitter:title"]', 'content', m.title);
    setMeta('meta[property="og:description"]', 'content', m.ogd);
    setMeta('meta[name="twitter:description"]', 'content', m.ogd);
    setMeta('meta[property="og:locale"]', 'content', m.locale);
    setMeta('meta[property="og:locale:alternate"]', 'content', m.alt);
    setMeta('meta[property="og:image:alt"]', 'content', m.title);
    // canonical stays https://liftelo.app/ (one page, two languages); hreflang alternates are static in the HTML
    var mail = 'mailto:' + CONTACT_EMAIL + '?subject=' + encodeURIComponent(m.subject) + '&body=' + encodeURIComponent(m.body);
    each(d.querySelectorAll('a[data-cta]'), function (a) { a.setAttribute('href', mail); });
    each(d.querySelectorAll('a[data-mail]'), function (a) { a.setAttribute('href', mail); a.textContent = CONTACT_EMAIL; });
    if (save) { try { localStorage.setItem(STORE_KEY, l); } catch (e) { /* storage blocked: fine */ } }
  }

  function initialLang() {
    var q = /[?&]lang=(en|hr)\b/.exec(location.search);
    if (q) return q[1];
    try { var s = localStorage.getItem(STORE_KEY); if (s === 'en' || s === 'hr') return s; } catch (e) { /* ignore */ }
    return (navigator.language || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'hr';
  }

  each(d.querySelectorAll('[data-set]'), function (b) {
    b.addEventListener('click', function () { setLang(b.getAttribute('data-set'), true); });
  });
  setLang(initialLang(), false);

  // gallery arrows
  each(d.querySelectorAll('[data-rail]'), function (b) {
    b.addEventListener('click', function () {
      var rail = d.getElementById('rail-' + b.getAttribute('data-rail'));
      var fig = rail.querySelector('figure');
      var step = (fig ? fig.getBoundingClientRect().width : 300) + 20;
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      rail.scrollBy({ left: step * Number(b.getAttribute('data-dir')), behavior: reduce ? 'auto' : 'smooth' });
    });
  });
})();
