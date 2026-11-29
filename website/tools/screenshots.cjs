/* Website screenshot generator (dev-only; not part of the published site).
 *
 * Takes the real Liftelo frontend (frontend/, run with vite) and drives it with Playwright against the mock API
 * harness frontend/scripts/mobile-check/mock.cjs. Responses are post-processed here so that EVERYTHING visible is
 * generic, fictional demo data (no real people, companies or e-mail addresses) and so that the texts match the
 * app language (hr / en). App behaviour is not changed; only the data used for these screenshots.
 *
 *   cd frontend && npx vite --port 5731 --strictPort &
 *   cd website/tools && NODE_PATH=$(npm root -g) node screenshots.cjs <rawOutDir> [BASE=http://localhost:5731]
 *   python3 website/tools/optimize-images.py <rawOutDir> website/img      (PNG -> WebP)
 *
 * Output: <rawOutDir>/<lang>-<shot>.png, deviceScaleFactor 2 (phone 390x844, desktop 1440x900).
 */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('../../frontend/scripts/mobile-check/mock.cjs')

const outDir = process.argv[2]
const BASE = process.argv[3] || process.env.BASE || 'http://localhost:5731'
if (!outDir) { console.error('usage: screenshots.cjs <outDir> [BASE]'); process.exit(2) }
fs.mkdirSync(outDir, { recursive: true })

// ---------------------------------------------------------------- generic demo data
const LONG = 'Stambena zgrada Vukovarska avenija 123 - Kombinirani ulaz A i B (Ivana Gundulica)'
const COMMON = [
  [LONG, 'Zgrada Vukovarska 12'],
  ['Lokacija 2', 'Poslovni centar Delta'],
  ['Lokacija 3', 'Stambena zgrada Park'],
  ['Zgrada 4 - Ulica Ivana Mažuranića', 'Hotel Primjer'],
  ['Zgrada 5 - Ulica Ivana Mažuranića', 'Škola Sunce'],
  ['Zgrada 6 - Ulica Ivana Mažuranića', 'Zgrada Lipa'],
  ['Zgrada 7 - Ulica Ivana Mažuranića', 'Ured Maestral'],
  ['Rijeka Dizalo servis d.o.o.', 'Demo Lift d.o.o.'],
  ['Technique d.o.o.', 'Demo Servis d.o.o.'],
  ['mario.verylongemailaddress@example-company.com', 'petra.novak@demo-lift.example'],
  ['marijana.kovacevic', 'petra.novak'],
  ['Marijana Kovačević', 'Petra Novak'],
  ['Marijana', 'Petra'],
  ['Ivan Horvat', 'Luka Perić'],
  ['Marko Perić', 'Marko Babić'],
  ['Marko Marić', 'Tomislav Kovač'],
  ['Ana Anić', 'Ana Jurić'],
  ['Ulica kralja Zvonimira 12, 51000 Rijeka', 'Vukovarska 12, 10000 Zagreb'],
  ['+385 91 234 5678', '+385 91 555 0101'],
  ['Upravitelj d.o.o.', 'Upravitelj Zagreb d.o.o.'],
  ['"Napomena"', '"Ključ strojarnice kod portira."'],
  ['Ulica 1, Rijeka', 'Vukovarska 12, 10000 Zagreb'],
  ['12345678901', '00000000000'],
  ['"Ivan"', '"Petra Novak"'],
  ['"+385"', '"+385 1 555 0100"'],
  ['ivan.horvat.s.jako.dugim.emailom@primjer-tvrtke.hr', 'luka.peric@demo-lift.example'],
  ['admin2@primjer-tvrtke.hr', 'iva.maric@demo-lift.example'],
  ['viewer@primjer-tvrtke.hr', 'upravitelj@demo-lift.example'],
  ['disabled@primjer-tvrtke.hr', 'dino.matic@demo-lift.example'],
  ['invited@primjer-tvrtke.hr', 'novi.serviser@demo-lift.example'],
  ['Disabled Dan', 'Dino Matić'],
  ['Second Admin', 'Iva Marić'],
  ['"comment":"ok"', '"comment":"Sve uredno"'],
  ['Dizalo se zaustavlja između katova.', 'Dizalo se zaustavlja između katova.'],
  ['Potrebna zamjena kontaktora i provjera vrata kabine - dug opis koji se mora prelomiti u više redova na malom ekranu.', 'Potrebna zamjena kontaktora i provjera vrata kabine.'],
]
const EN = [
  ['Ključ strojarnice kod portira.', "Machine room key at the porter's desk."],
  ['Vrata kabine se ne zatvaraju do kraja, dizalo je zaustavljeno na 3. katu.', 'Car door does not close fully; the elevator is stopped at the 3rd floor.'],
  ['komplet kotačića vrata', 'door roller set'],
  ['Bučan pogon pri vožnji prema gore; dizalo radi, ali treba zamijeniti ležaj.', 'Noisy drive when travelling up; the elevator runs but the bearing needs replacing.'],
  ['ležaj motora 6208', 'motor bearing 6208'],
  ['Trepće svjetlo u kabini.', 'Car light is flickering.'],
  ['Preporuka: zamijeniti zaštitnu gumu na vratima kod sljedećeg servisa.', 'Recommendation: replace the door safety edge at the next service.'],
  ['Zamjena užadi dogovorena s upraviteljem.', 'Rope replacement agreed with the building manager.'],
  ['set užadi 8 mm', '8 mm rope set'],
  ['Prekidač u jami nije radio.', 'The pit switch was not working.'],
  ['Dizalo se zaustavlja između katova.', 'The elevator stops between floors.'],
  ['Potrebna zamjena kontaktora i provjera vrata kabine.', 'Contactor replacement and a car door check are needed.'],
  ['Sve uredno', 'All in order'],
  ['Zamjena kontaktora u strojarnici', 'Contactor replacement in the machine room'],
  ['Zamjena kontaktora', 'Contactor replacement'],
  ['Podmazivanje vodilica', 'Guide rail lubrication'],
  ['Provjeriti vrata kabine', 'Check the car door'],
  ['Primljeno e-mailom od upravitelja', 'Received by e-mail from the building manager'],
  ['Upravitelj zgrade', 'Building manager'],
  ['Klijent odbio potpisati', 'Client declined to sign'],
  ['Opća napomena', 'General note'],
]

const rep = (text, pairs) => { for (const [a, b] of pairs) text = text.split(a).join(b); return text }

const STATUS_OK = 'O.K.'
const STATUS_WARN = 'Potreban popravak - Dizalo u funkciji'
const STATUS_BAD = 'Potreban popravak - Dizalo nije u funkciji'
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString()
const demoLocations = () => {
  const base = [
    ['Zgrada Vukovarska 12', 'Vukovarska 12, 10000 Zagreb', ['Lift A', 'Lift B'], [STATUS_OK, STATUS_BAD], 'Ivana Babić', 'Upravitelj Zagreb d.o.o.'],
    ['Poslovni centar Delta', 'Savska cesta 88, 10000 Zagreb', ['Lift A', 'Lift B', 'Teretno'], [STATUS_OK, STATUS_WARN, STATUS_OK], 'Davor Kovač', 'Delta upravljanje d.o.o.'],
    ['Stambena zgrada Park', 'Ulica Park 5, 21000 Split', ['Lift A', 'Lift B'], [STATUS_WARN, STATUS_OK], 'Maja Šimić', 'Park upravitelj d.o.o.'],
    ['Hotel Primjer', 'Obala 3, 51000 Rijeka', ['Lift A', 'Lift B'], [STATUS_OK, STATUS_OK], 'Nikola Radić', 'Hotel Primjer d.o.o.'],
    ['Škola Sunce', 'Školska 7, 31000 Osijek', ['Lift A'], [STATUS_OK], 'Ana Matić', 'Grad (odjel za školstvo)'],
    ['Zgrada Lipa', 'Lipa 21, 10000 Zagreb', ['Lift A', 'Lift B'], [STATUS_OK, STATUS_OK], 'Tomislav Vuković', 'Lipa upravitelj d.o.o.'],
    ['Ured Maestral', 'Riva 10, 23000 Zadar', ['Lift A', 'Lift B'], [STATUS_WARN, STATUS_OK], 'Katarina Pavić', 'Maestral d.o.o.'],
    ['Zgrada Borik', 'Borik 4, 52100 Pula', ['Lift A'], [STATUS_OK], 'Josip Knežević', 'Borik upravitelj d.o.o.'],
  ]
  return base.map(([name, address, els, sts, contact, upr], i) => ({
    id: i + 1, name, address, rms_frequency: 1, contact_person: contact, contact_phone: `+385 91 555 01${String(i + 1).padStart(2, '0')}`,
    upravitelj: upr, kljuc_strojarnice: 'Portir', notes: 'Ključ strojarnice kod portira.', latitude: 45.8, longitude: 15.97,
    status: sts.includes(STATUS_BAD) ? STATUS_BAD : sts.includes(STATUS_WARN) ? STATUS_WARN : STATUS_OK, last_activity: daysAgo(2 + i),
    elevators: els.map((label, k) => ({ id: (i + 1) * 10 + k + 1, label, serial_number: `SN-${(i + 1) * 1000 + k * 111 + 204}` })),
    elevator_statuses: els.map((label, k) => ({ elevator_label: label, status: sts[k] })),
  }))
}

// Logo of the fictional demo company (shown in Settings -> company card); served for /api/uploads/*
const DEMO_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#fff"/><rect x="14" y="14" width="92" height="92" rx="22" fill="#0f766e"/><path d="M40 30h16v44h24v16H40z" fill="#fff"/></svg>`

function buildOverview(locs) {
  const now = new Date(); const m = now.getMonth() + 1
  let inv = 0; let not = 0
  const rows = locs.map((l, i) => {
    const months = {}
    for (let k = 1; k <= m; k++) {
      if ((i * 3 + k) % 7 === 0) continue // a few gaps
      const invoiced = k < m - 1 || (k === m - 1 && i % 2 === 0)
      if (invoiced) inv++; else not++
      months[k] = { service_date: new Date(Date.UTC(now.getFullYear(), k - 1, 3 + ((i * 5 + k * 3) % 22))).toISOString(), invoice_status: invoiced ? 'invoiced' : 'not_invoiced' }
    }
    return { location_id: l.id, location_name: l.name, months }
  })
  return { rows, inv, not }
}

function transform(p, data, lang, method) {
  const locs = demoLocations()
  if (p === '/home/summary') {
    data.user = { id: 1, name: 'Petra' }
    data.rms_summary = { expected: 8, done: 5, late: 1, missing: 2 }
    data.rms_missing_locations = [locs[3], locs[5]].map((l) => ({ id: l.id, name: l.name }))
    data.alerts = { count: 2 }
    data.work_orders = { open_assigned_count: 3, items: [
      { id: 1, location_id: 2, location_name: locs[1].name, due_date: new Date(Date.now() - 2 * 864e5).toISOString() },
      { id: 2, location_id: 3, location_name: locs[2].name, due_date: new Date(Date.now() + 3 * 864e5).toISOString() },
      { id: 3, location_id: 7, location_name: locs[6].name, due_date: new Date(Date.now() + 9 * 864e5).toISOString() },
    ] }
    data.vehicles = { expiring_soon_count: 1, expiring_soon_list: [{ id: 1, name: 'Renault Kangoo ZG-1234-AB', registration_expiry_date: new Date(Date.now() + 12 * 864e5).toISOString().slice(0, 10) }] }
    data.notifications = { has_rms_alerts: true, overdue_work_orders_count: 1, rms_coverage_low: false }
  }
  if (p === '/locations' || p === '/locations/with-last-activity') return locs
  if (/^\/locations\/\d+$/.test(p)) return locs[Number(p.split('/').pop()) - 1] || locs[0]
  if (/^\/locations\/\d+\/elevators/.test(p)) return (locs[Number(p.split('/')[2]) - 1] || locs[0]).elevators
  if (/^\/locations\/\d+\/active-status$/.test(p)) return { status: STATUS_BAD, source: 'rms', updatedAt: daysAgo(2) }
  if (/^\/locations\/\d+\/rms-visits\/latest$/.test(p)) {
    return { id: 3, location_id: 1, visit_date: daysAgo(3).slice(0, 10), created_at: daysAgo(3), items: [
      { id: 1, elevator_label: 'Lift A', status: STATUS_OK, comment: 'Sve uredno' },
      { id: 2, elevator_label: 'Lift B', status: STATUS_BAD, comment: 'Vrata kabine se ne zatvaraju do kraja, dizalo je zaustavljeno na 3. katu.' },
    ] }
  }
  if (/^\/locations\/\d+\/rms-visits$/.test(p)) {
    const now = new Date()
    return [0, 1, 2, 3, 4].map((k) => { const dt = new Date(now.getFullYear(), now.getMonth() - k, 8 + k); return { id: 30 - k, location_id: 1, visit_date: dt.toISOString().slice(0, 10), rms_month: new Date(dt.getFullYear(), dt.getMonth(), 1).toISOString().slice(0, 10), created_at: dt.toISOString() } })
  }
  if (/^\/rms-visits\/location\/\d+$/.test(p)) return [0, 1, 2, 3, 4].map((k) => ({ id: 30 - k, visit_date: daysAgo(3 + k * 30).slice(0, 10), created_at: daysAgo(3 + k * 30), notes_general: k === 0 ? 'Sve uredno osim vrata kabine.' : null, technician: k % 2 ? 'Marko Babić' : 'Luka Perić', user_id: 2 }))
  if (/^\/interventions\/by-location\/\d+$/.test(p)) return [{ id: 2, visit_date: daysAgo(9).slice(0, 10), date: daysAgo(9), status: STATUS_WARN, type: 'POZIV', technician: 'Luka Perić', created_at: daysAgo(9), description: 'Zamjena kontaktora.' }]
  if (p === '/rms-overview' && method === 'GET' && Array.isArray(data)) return buildOverview(locs).rows
  if (p === '/rms-overview/kpi') { const o = buildOverview(locs); data.total_rms = o.inv + o.not; data.invoiced = o.inv; data.not_invoiced = o.not }
  if (p === '/company-users' && data.members) data.members = data.members.filter((m) => m.id !== 5 && m.id !== 4)
  if (p === '/company') { data.logo_path = '/uploads/logos/1-logo.svg'; data.name = 'Demo Lift d.o.o.' }
  if (/^\/billing\/current$/.test(p) && data.subscription?.plan) { data.subscription.plan.price_cents = 17900; data.subscription.plan.name = 'Pro'; data.subscription.plan.trial_days = 14 }
  if (p === '/billing/plans' && Array.isArray(data)) data.forEach((pl) => { pl.price_cents = ({ starter: 7900, pro: 17900, corporate: 39900 })[pl.code] ?? pl.price_cents; pl.trial_days = 14 })
  if (p === '/interventions' || /^\/interventions\/\d+$/.test(p)) {
    const fix = (it) => { if (it && typeof it === 'object') { it.notes = 'Kontaktor zamijenjen, probna vožnja uredna.'; it.items = [{ id: 1, elevator_label: 'Lift A', comment: 'Sve uredno' }, { id: 2, elevator_label: 'Lift B', comment: 'Zamijenjen kontaktor' }] } return it }
    Array.isArray(data) ? data.forEach(fix) : fix(data)
  }
  return data
}

function rewriteText(text, lang) {
  let t = rep(text, COMMON)
  if (lang === 'en') t = rep(t, EN)
  // Croatian free-text translated; en-only fixes for strings that stay in the language of the mock
  return t
}

// ---------------------------------------------------------------- shots
const PHONE = { w: 390, h: 844 }
const DESK = { w: 1440, h: 900 }
const qrToken = (elId) => `Qk7Zp2mX9aLw4RtYb${String(elId).padStart(3, '0')}0Zee`

const shots = [
  // phone
  { name: 'phone-home', vp: PHONE, path: '/dashboard/home' },
  { name: 'phone-qr', vp: PHONE, path: `/q/${qrToken(12)}` },
  { name: 'phone-rms-new', vp: PHONE, path: `/q/${qrToken(12)}`, click: 'rms' },
  { name: 'phone-location', vp: PHONE, path: '/dashboard/locations/1' },
  { name: 'phone-faults', vp: PHONE, path: '/dashboard/findings' },
  { name: 'phone-calendar', vp: PHONE, path: '/dashboard/calendar', scroll: 330 },
  { name: 'phone-report', vp: PHONE, path: '/dashboard/interventions/2' },
  { name: 'phone-import', vp: PHONE, path: '/dashboard/import', importFile: true },
  { name: 'phone-share', vp: PHONE, path: `/s/${mock.SHARE_TOKEN}`, anon: true },
  { name: 'phone-users', vp: PHONE, path: '/dashboard/users', scroll: 560 },
  { name: 'phone-dark', vp: PHONE, path: '/dashboard/home', dark: true },
  // desktop
  { name: 'desk-home', vp: DESK, path: '/dashboard/home' },
  { name: 'desk-locations', vp: DESK, path: '/dashboard/locations', hideMap: true },
  { name: 'desk-calendar', vp: DESK, path: '/dashboard/calendar' },
  { name: 'desk-overview', vp: DESK, path: '/dashboard/rms-overview' },
  { name: 'desk-users', vp: DESK, path: '/dashboard/users' },
  { name: 'desk-settings', vp: DESK, path: '/dashboard/settings', branding: true },
  { name: 'desk-report', vp: DESK, path: '/dashboard/interventions/2' },
]
const only = process.env.ONLY ? process.env.ONLY.split(',') : null
const langs = process.env.LANGS ? process.env.LANGS.split(',') : ['hr', 'en']

;(async () => {
  const browser = await chromium.launch()
  for (const lang of langs) {
    for (const s of shots) {
      if (only && !only.includes(s.name)) continue
      const mobile = s.vp.w < 1024
      const ctx = await browser.newContext({
        viewport: { width: s.vp.w, height: s.vp.h }, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile,
        userAgent: mobile ? devices['iPhone 13'].userAgent : undefined, locale: lang === 'hr' ? 'hr-HR' : 'en-GB',
        timezoneId: 'Europe/Zagreb',
      })
      mock.setAuthed(!s.anon)
      mock.resetShare && mock.resetShare()
      mock.setLanguage(lang)
      await ctx.addInitScript(([l, dk]) => { localStorage.setItem('liftelo_language', l); if (dk) localStorage.setItem('liftelo-theme', 'dark') }, [lang, !!s.dark])
      await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
        const st = document.createElement('style')
        st.textContent = '.tsqd-parent-container,[class*="tsqd-"]{display:none!important}*{caret-color:transparent!important}'
        document.head.appendChild(st)
      }))
      await ctx.route(/googleapis\.com|gstatic\.com|google\.com\/maps/, (r) => r.abort())
      await ctx.route('**/api/**', async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname.startsWith('/api/uploads')) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: DEMO_LOGO })
        const p = url.pathname.replace(/^\/api/, '')
        const proxy = {
          request: () => req,
          continue: (...a) => route.continue(...a),
          fulfill: async (o) => {
            let body = o.body
            if (typeof body === 'string' && (o.contentType || '').includes('json') && (o.status ?? 200) === 200) {
              let data = JSON.parse(body)
              const t = transform(p, data, lang, req.method())
              if (t !== undefined) data = t
              body = rewriteText(JSON.stringify(data), lang)
            }
            return route.fulfill({ ...o, body })
          },
        }
        return mock.handle(proxy, 'admin')
      })
      const page = await ctx.newPage()
      page.on('pageerror', (e) => console.log('PAGEERROR', lang, s.name, e.message))
      await page.goto(BASE + s.path, { waitUntil: 'networkidle' })
      await page.waitForTimeout(900)
      if (s.importFile) {
        const csv = 'Naziv;Adresa;Dizalo;Serijski broj\nZgrada Vukovarska 12;Vukovarska 12, 10000 Zagreb;Lift A;SN-1204\nZgrada Vukovarska 12;Vukovarska 12, 10000 Zagreb;Lift B;SN-1315\nPoslovni centar Delta;Savska cesta 88, 10000 Zagreb;Lift A;SN-2204\nStambena zgrada Park;Ulica Park 5, 21000 Split;Lift A;SN-3204\n'
        await page.locator('[data-testid=import-file-input]').setInputFiles({ name: 'lokacije.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
        await page.waitForTimeout(1200)
      }
      if (s.branding) { await page.evaluate(() => { const el = document.querySelector('[data-testid=branding-card]'); if (el) el.scrollIntoView({ block: 'start' }) }); await page.waitForTimeout(500) }
      if (s.click === 'rms') {
        const btn = page.locator('button', { hasText: /RMS/ }).first()
        await btn.click().catch(() => console.log('no rms button', s.name))
        await page.waitForTimeout(900)
      }
      if (s.hideMap) await page.evaluate(() => { const l = document.querySelector('[data-testid=map-legend]'); if (l && l.parentElement) l.parentElement.style.display = 'none' })
      await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); window.getSelection()?.removeAllRanges() })
      if (s.scroll) { await page.evaluate((y) => { window.scrollTo(0, y); document.querySelectorAll('main').forEach((m) => { m.scrollTop = y }) }, s.scroll); await page.waitForTimeout(400) }
      await page.screenshot({ path: path.join(outDir, `${lang}-${s.name}.png`) })
      console.log('shot', lang, s.name)
      await ctx.close()
    }
  }
  await browser.close()
})()
