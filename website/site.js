/* Liftelo public site: language switch, ONE controlled CTA, scroll polish. No cookies, no network calls, no tracking. */
(function () {
  'use strict';

  /* ==========================================================================================================
   * CTA CONTROL BLOCK  -  every "primary CTA" button on the page (header, hero, plans, final band) reads this.
   *
   *   Fallback:        mode = 'early_access'  ->  "Request early access" = mailto: CONTACT_EMAIL
   *   When sign-up opens, change ONE line:   var CTA_MODE = 'signup';   ->  "Start 14 days free" -> /register
   *
   * CONTACT_EMAIL is a placeholder (info@liftelo.app): Mario must confirm it.
   * ========================================================================================================== */
  var CONTACT_EMAIL = 'info@liftelo.app';
  var CTA_MODE = 'signup'; // public sign-up is open (early_access = mailto fallback)
  var CTA = {
    early_access: {
      label: { hr: 'Zatražite rani pristup', en: 'Request early access' },
      href: function (l) {
        var s = l === 'en' ? 'Early access to Liftelo' : 'Rani pristup Liftelu';
        var b = l === 'en' ? 'Hello,\n\nwe would like early access to Liftelo.\n\nCompany:\nNumber of technicians:\n' : 'Dobar dan,\n\nzanima nas rani pristup Liftelu.\n\nTvrtka:\nBroj servisera:\n';
        return 'mailto:' + CONTACT_EMAIL + '?subject=' + encodeURIComponent(s) + '&body=' + encodeURIComponent(b);
      }
    },
    signup: {
      label: { hr: 'Započnite 14 dana besplatno', en: 'Start 14 days free' },
      href: function () { return 'https://app.liftelo.app/register'; }
    }
  };
  /* ========================================================================================================== */

  var STORE_KEY = 'liftelo_site_lang'; // remembers the chosen language in this browser only (localStorage, no cookie)
  var d = document, root = d.documentElement;
  var META = {
    hr: { title: 'Liftelo – aplikacija za održavanje dizala', desc: 'Liftelo je aplikacija za firme koje održavaju dizala: RMS servisi, intervencije, radni nalozi, kvarovi i PDF izvještaji s potpisom na jednom mjestu – s mobitela, bez papira.', ogd: 'RMS servisi, intervencije, radni nalozi, kvarovi i PDF izvještaji s potpisom na jednom mjestu – s mobitela, bez papira.', locale: 'hr_HR', alt: 'en_US' },
    en: { title: 'Liftelo – elevator maintenance app', desc: 'Liftelo is an app for companies that maintain elevators: RMS service visits, interventions, work orders, faults and signed PDF reports in one place, from your phone, without paper.', ogd: 'RMS service visits, interventions, work orders, faults and signed PDF reports in one place, from your phone, without paper.', locale: 'en_US', alt: 'hr_HR' }
  };

  function setMeta(sel, attr, val) { var el = d.querySelector(sel); if (el) el.setAttribute(attr, val); }
  function each(list, fn) { for (var i = 0; i < list.length; i++) fn(list[i]); }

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
    each(d.querySelectorAll('[data-href-en]'), function (el) {
      if (!el.hasAttribute('data-href-hr')) el.setAttribute('data-href-hr', el.getAttribute('href'));
      el.setAttribute('href', el.getAttribute(l === 'en' ? 'data-href-en' : 'data-href-hr'));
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
    var c = CTA[CTA_MODE];
    each(d.querySelectorAll('a[data-cta]'), function (a) {
      a.setAttribute('href', c.href(l));
      var lab = a.querySelector('[data-cta-label]');
      if (lab) lab.textContent = c.label[l];
    });
    each(d.querySelectorAll('a[data-mail]'), function (a) { a.setAttribute('href', CTA.early_access.href(l)); a.textContent = CONTACT_EMAIL; });
    each(d.querySelectorAll('[data-early]'), function (el) { el.hidden = CTA_MODE !== 'early_access'; });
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

  // header border once scrolled
  var hdr = d.getElementById('hdr');
  function onScroll() { hdr.classList.toggle('scrolled', window.scrollY > 8); }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // gentle reveal on scroll (skipped for reduced motion; content stays visible without JS)
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reduce && 'IntersectionObserver' in window) {
    root.classList.add('js');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.05 });
    each(d.querySelectorAll('.rv'), function (el) { io.observe(el); });
  }
})();
