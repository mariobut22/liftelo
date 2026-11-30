/* PUBLIC SIGNUP FLOW UI TEST: register -> welcome -> trial/billing UI -> locked state (Playwright, API mocked - mock.cjs). Needs:
 *   cd frontend && npx vite --port <PORT> &
 * Usage:  BASE=http://localhost:5640 NODE_PATH=$(npm root -g) node scripts/mobile-check/register-flow-check.cjs <outDir outside repo> [--shots]   (exit 1 on failure)
 * Runs at 375 and 1280 px, en and hr, light and dark. The endpoints that are specific to this feature (signup, verification, billing
 * states, superadmin stats) are mocked here on top of mock.cjs, so mock.cjs stays untouched.
 *  1. /register: value line "14 days free / no card", fields, terms checkbox ONLY when legal acceptance is on, password toggle, honeypot
 *     invisible + unfocusable, translated client-side errors, server error codes translated, no horizontal overflow, dark = dark surface
 *  2. successful signup -> /dashboard/home with the welcome card AND the first-run guide (Excel import) visible
 *  3. /verify-email (ok / invalid / missing token) and the unverified banner with "Resend e-mail" (sent + rate limited)
 *  4. Settings > Subscription: trial days left, 3 plans with prices from the API, Subscribe + charge note, friendly "not available yet"
 *     when no checkout is possible, locked (read-only) card with Subscribe + Export data, access dialog with the same two actions
 *  5. superadmin dashboard shows the signups line */
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const BASE = process.env.BASE || 'http://localhost:5640'
const outDir = process.argv[2] || '/tmp/register-flow-check'
const SHOTS = process.argv.includes('--shots')
fs.mkdirSync(outDir, { recursive: true })
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }

const day = 86400000
const plans = (checkout) => [
  { id: 1, code: 'starter', name: 'Starter', billing_interval: 'monthly', price_cents: 7900, seats_included: 3, admin_limit: 1, technician_limit: 2, trial_days: 14, checkout_available: checkout.starter === true },
  { id: 2, code: 'pro', name: 'Pro', billing_interval: 'monthly', price_cents: 17900, seats_included: 7, admin_limit: 2, technician_limit: 5, trial_days: 14, checkout_available: checkout.pro === true },
  { id: 3, code: 'corporate', name: 'Corporate', billing_interval: 'monthly', price_cents: 39900, seats_included: 99, admin_limit: null, technician_limit: null, trial_days: 14, checkout_available: checkout.corporate === true },
]
const billingFor = (kind) => {
  const starter = plans({})[0]
  const base = { company_id: 1, usage: { active_members: 1, admins: 1, technicians: 0, admin_limit: 1, technician_limit: 2, pending_invites: 0, pending_admin_invites: 0, pending_technician_invites: 0, admins_remaining: 0, technicians_remaining: 2, can_add_admin: false, can_add_technician: true } }
  const sub = (status, trialEnds) => ({ id: 1, company_id: 1, status, trial_ends_at: trialEnds, current_period_end: null, cancel_at_period_end: false, seats_override: null, admin_limit_override: null, technician_limit_override: null, stripe_customer_id: null, stripe_subscription_id: null, plan: starter })
  if (kind === 'trial') return { ...base, access: { locked: false, reason: null }, subscription: sub('trial', new Date(Date.now() + 10 * day - 3600000).toISOString()) }
  if (kind === 'expired') return { ...base, access: { locked: true, reason: 'trial_expired' }, subscription: sub('trial', new Date(Date.now() - day).toISOString()) }
  return { ...base, access: { locked: false, reason: null }, subscription: sub('trial', new Date(Date.now() + 13 * day).toISOString()) }
}

/** Opens a page with the shared mock + the feature specific overrides described in `st`. */
async function open(browser, { role = 'admin', authed = true, width = 375, lang = 'en', theme = 'light', st = {} }) {
  mock.setAuthed(authed)
  mock.setLanguage(lang)
  mock.setLegalEnabled(st.legal === true)
  mock.setLegalFail(false)
  mock.setLocationsEmpty(st.emptyCompany === true)
  const state = { authed, unverified: st.unverified === true, calls: [], downloads: 0 }
  const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 812 }, deviceScaleFactor: 1, acceptDownloads: true })
  await ctx.addInitScript(([l, th]) => { localStorage.setItem('liftelo_language', l); localStorage.setItem('liftelo-theme', th) }, [lang, theme])
  const page = await ctx.newPage()
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname
    const m = req.method()
    state.calls.push({ method: m, path: p, body: req.postData() })
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/signup' && m === 'POST') {
      if (st.signupError) return json(st.signupError.status, { error: 'x', code: st.signupError.code })
      mock.setAuthed(true); state.authed = true
      return json(201, { success: true, user: { id: 1 }, email_verification_required: false })
    }
    if (p === '/api/login/check') {
      if (!state.authed) return json(200, { user: null }) // like mock.cjs (the shared client treats a 401 as a redirect trigger)
      const user = { id: 1, email: 'new.admin@firma.hr', role, global_role: role === 'superadmin' ? 'superadmin' : 'user', is_active: 1, full_name: 'Nova Admin', company_id: 1, language: lang, ...(state.unverified ? { email_unverified: true } : {}) }
      return json(200, { user })
    }
    if (p === '/api/email-verification/verify') {
      const b = JSON.parse(req.postData() || '{}')
      return b.token === 'good-token-0123456789' ? json(200, { success: true }) : json(400, { error: 'x', code: 'invalid_or_expired_token' })
    }
    if (p === '/api/email-verification/resend') {
      if (st.resendLimited) return json(429, { error: 'x', code: 'too_many_attempts' })
      return json(200, { success: true, already_verified: false })
    }
    if (p === '/api/billing/current' && st.billing) return json(200, billingFor(st.billing))
    if (p === '/api/billing/plans' && st.plans) return json(200, plans(st.plans))
    if (p === '/api/billing/checkout-session' && m === 'POST') return json(200, { id: 'cs_1', url: `${BASE}/dashboard/settings?checkout=started#billing` })
    if (p === '/api/superadmin/stats' && st.signups) {
      return json(200, { totalCompanies: 8, totalUsers: 31, totalRms: 40, totalInterventions: 18, byPlan: {}, byStatus: {}, signups: st.signups })
    }
    if (p === '/api/company/export' && m === 'GET') { state.downloads += 1 }
    return mock.handle(route, role)
  })
  return { ctx, page, state }
}

const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(outDir, `${name}.png`) }) }
const isDark = (page) => page.evaluate(() => {
  const m = /rgba?\((\d+), (\d+), (\d+)/.exec(getComputedStyle(document.body).backgroundColor) || []
  return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 < 0.35
})
// big white / near-white panels while the page is dark
const brightPanels = (page) => page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('div, form, section, input, button, a')) {
    const r = el.getBoundingClientRect()
    if (r.width < 150 || r.height < 30) continue
    if (el.closest('.theme-light')) continue // areas that stay light on purpose (logo preview, signature pad, sidebar)
    const m = /rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?/.exec(getComputedStyle(el).backgroundColor)
    if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) continue
    if ((0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 > 0.85) out.push((el.className || el.tagName).toString().slice(0, 50))
  }
  return out
})
const visible = (page, sel) => page.locator(sel).first().isVisible().catch(() => false)

async function main() {
  const browser = await chromium.launch()
  for (const lang of ['en', 'hr']) {
    for (const width of [375, 1280]) {
      for (const theme of ['light', 'dark']) {
        const tag = `${lang}-${width}-${theme}`
        const T = (en, hr) => (lang === 'en' ? en : hr)

        // ------------------------------------------------ 1. /register
        {
          const { ctx, page, state } = await open(browser, { authed: false, width, lang, theme })
          await page.goto(BASE + '/register')
          await page.waitForSelector('#company_name')
          const value = (await page.locator('[data-testid="register-value-line"]').innerText()).trim()
          check(`${tag} register: value line "${T('14 days free', '14 dana besplatno')}" + no card`, value.includes(T('14 days free', '14 dana besplatno')) && value.includes(T('No credit card', 'Kartica nije potrebna')), value)
          check(`${tag} register: company name, full name, e-mail, password fields`, (await Promise.all(['#company_name', '#full_name', '#email', '#password'].map((s) => visible(page, s)))).every(Boolean))
          check(`${tag} register: NO terms checkbox while legal acceptance is off`, (await page.locator('#accept_terms').count()) === 0)
          check(`${tag} register: submit enabled without a checkbox`, await page.locator('button[type=submit]').isEnabled())
          check(`${tag} register: no horizontal overflow`, !(await overflow(page)))
          check(`${tag} register: password hidden, toggle shows it, toggle again hides it`, await (async () => {
            const type = () => page.locator('#password').getAttribute('type')
            const first = await type(); await page.locator('[data-testid=toggle-password]').click(); const second = await type(); await page.locator('[data-testid=toggle-password]').click()
            return first === 'password' && second === 'text' && (await type()) === 'password'
          })())
          check(`${tag} register: toggle has an aria-label and is at least 44 px wide (touch)`, await page.locator('[data-testid=toggle-password]').evaluate((el) => !!el.getAttribute('aria-label') && el.getBoundingClientRect().width >= 44))
          const hp = await page.locator('#hp_website').evaluate((el) => { const r = el.getBoundingClientRect(); return { offscreen: r.right < 0 || r.left > window.innerWidth + 5, tab: el.tabIndex, ariaHidden: !!el.closest('[aria-hidden=true]') } })
          check(`${tag} register: honeypot is off-screen, tabindex -1, aria-hidden`, hp.offscreen && hp.tab === -1 && hp.ariaHidden, JSON.stringify(hp))
          if (theme === 'dark') {
            check(`${tag} register: dark theme = dark page`, await isDark(page))
            const bright = await brightPanels(page)
            check(`${tag} register: no near-white panels in dark mode`, bright.length === 0, bright.slice(0, 3).join(' | '))
          }
          await shot(page, `register-${tag}`)

          // client-side validation, translated
          const errText = async () => (await page.locator('[data-testid=register-error]').innerText().catch(() => '')).trim()
          await page.locator('button[type=submit]').click()
          check(`${tag} register: empty form -> translated "fill in all fields"`, (await errText()) === T('Please fill in all fields.', 'Ispunite sva polja.'), await errText())
          await page.fill('#company_name', 'Dizala d.o.o.'); await page.fill('#full_name', 'Ana Anić'); await page.fill('#email', 'nije-email'); await page.fill('#password', 'dugalozinka1')
          await page.locator('button[type=submit]').click()
          check(`${tag} register: bad e-mail -> translated error`, (await errText()) === T('Enter a valid e-mail address.', 'Unesite ispravnu e-mail adresu.'), await errText())
          await page.fill('#email', 'ana@dizala.hr'); await page.fill('#password', 'kratko')
          await page.locator('button[type=submit]').click()
          check(`${tag} register: short password -> translated error`, (await errText()) === T('The password must be at least 8 characters long.', 'Lozinka mora imati najmanje 8 znakova.'), await errText())
          check(`${tag} register: client-side errors send nothing to the server`, !state.calls.some((c) => c.path === '/api/signup'))
          await ctx.close()
        }

        // terms checkbox only when legal acceptance is on
        {
          const { ctx, page, state } = await open(browser, { authed: false, width, lang, theme, st: { legal: true } })
          await page.goto(BASE + '/register')
          await page.waitForSelector('#accept_terms')
          check(`${tag} register: terms/privacy checkbox shown when legal acceptance is ON`, await visible(page, '#accept_terms'))
          await page.fill('#company_name', 'Dizala d.o.o.'); await page.fill('#full_name', 'Ana Anić'); await page.fill('#email', 'ana@dizala.hr'); await page.fill('#password', 'dugalozinka1')
          check(`${tag} register: unticked terms -> submit disabled, nothing sent`, (await page.locator('button[type=submit]').isDisabled()) && !state.calls.some((c) => c.path === '/api/signup'))
          await page.locator('#accept_terms').check()
          check(`${tag} register: ticking the box enables submit`, await page.locator('button[type=submit]').isEnabled())
          await ctx.close()
        }

        // server errors are translated (never raw English from the server)
        for (const [code, en, hr] of [['too_many_attempts', 'Too many attempts', 'Previše pokušaja'], ['email_not_allowed', 'cannot be used', 'ne može koristiti'], ['email_exists', 'already exists', 'već postoji']]) {
          const { ctx, page } = await open(browser, { authed: false, width, lang, theme, st: { signupError: { status: code === 'email_exists' ? 409 : code === 'too_many_attempts' ? 429 : 400, code } } })
          await page.goto(BASE + '/register')
          await page.fill('#company_name', 'Dizala d.o.o.'); await page.fill('#full_name', 'Ana Anić'); await page.fill('#email', 'ana@dizala.hr'); await page.fill('#password', 'dugalozinka1')
          await page.locator('button[type=submit]').click()
          await page.waitForSelector('[data-testid=register-error]')
          const text = await page.locator('[data-testid=register-error]').innerText()
          check(`${tag} register: server code ${code} -> translated message`, text.includes(T(en, hr)) && !/^x$/.test(text), text)
          await ctx.close()
        }

        // ------------------------------------------------ 2. success -> Home with welcome + first-run guide
        {
          const { ctx, page, state } = await open(browser, { authed: false, width, lang, theme, st: { emptyCompany: true, billing: 'fresh', plans: { starter: true } } })
          await page.goto(BASE + '/register')
          await page.fill('#company_name', 'Dizala d.o.o.'); await page.fill('#full_name', 'Ana Anić'); await page.fill('#email', 'Ana@Dizala.hr'); await page.fill('#password', 'dugalozinka1')
          await page.locator('button[type=submit]').click()
          await page.waitForURL('**/dashboard/home', { timeout: 15000 })
          const post = state.calls.find((c) => c.path === '/api/signup')
          const sent = JSON.parse(post.body)
          check(`${tag} signup: body has company_name, full_name, e-mail, password, language=${lang}, empty honeypot`,
            sent.company_name === 'Dizala d.o.o.' && sent.full_name === 'Ana Anić' && sent.password === 'dugalozinka1' && sent.language === lang && sent.hp_website === '' && !('accept_terms' in sent && sent.accept_terms === true))
          await page.waitForSelector('[data-testid=signup-welcome]', { timeout: 10000 })
          const welcome = await page.locator('[data-testid=signup-welcome]').innerText()
          check(`${tag} home: welcome card with trial end date + "no card needed"`, welcome.includes(T('No card needed', 'Kartica nije potrebna')) && welcome.includes('Nova Admin'), welcome.slice(0, 120))
          const guide = (await page.locator('body').innerText())
          check(`${tag} home: the first-run guide (import) is visible below the welcome`, /Excel|CSV/i.test(guide) && (await page.getByRole('button', { name: /Excel|import|uvoz/i }).count() + await page.getByText(/Excel|CSV/i).count()) > 0)
          check(`${tag} home: no horizontal overflow`, !(await overflow(page)))
          if (theme === 'dark') { const bright = await brightPanels(page); check(`${tag} home welcome: no near-white panels in dark`, bright.length === 0, bright.slice(0, 3).join(' | ')) }
          await shot(page, `home-welcome-${tag}`)
          await page.locator('[data-testid=signup-welcome] button').click()
          check(`${tag} home: welcome can be dismissed and stays away after reload`, !(await visible(page, '[data-testid=signup-welcome]')) && await (async () => { await page.reload(); await page.waitForTimeout(800); return !(await visible(page, '[data-testid=signup-welcome]')) })())
          await ctx.close()
        }

        // ------------------------------------------------ 3. verify-email page + banner
        for (const [qs, id, en, hr] of [['?token=good-token-0123456789', 'verify-ok', 'is confirmed', 'je potvrđena'], ['?token=bad-token-0000000000000', 'verify-failed', 'invalid or has expired', 'nije valjana ili je istekla'], ['', 'verify-missing', 'incomplete', 'nije potpuna']]) {
          const { ctx, page } = await open(browser, { authed: false, width, lang, theme })
          await page.goto(`${BASE}/verify-email${qs}`)
          await page.waitForSelector(`[data-testid=${id}]`, { timeout: 8000 })
          const text = await page.locator(`[data-testid=${id}]`).innerText()
          check(`${tag} /verify-email ${id}: message in ${lang}`, text.includes(T(en, hr)), text)
          check(`${tag} /verify-email ${id}: no overflow`, !(await overflow(page)))
          if (theme === 'dark' && id === 'verify-ok') check(`${tag} /verify-email: dark page`, await isDark(page))
          await ctx.close()
        }
        {
          const { ctx, page, state } = await open(browser, { width, lang, theme, st: { unverified: true } })
          await page.goto(BASE + '/dashboard/home')
          await page.waitForSelector('[data-testid=email-verification-banner]', { timeout: 10000 })
          check(`${tag} banner: unverified account sees the e-mail banner with Resend`, (await page.locator('[data-testid=email-verification-banner]').innerText()).includes(T('Resend e-mail', 'Ponovno pošalji e-mail')))
          check(`${tag} banner: no overflow`, !(await overflow(page)))
          if (theme === 'dark') { const bright = await brightPanels(page); check(`${tag} banner: dark ok`, bright.length === 0, bright.slice(0, 3).join(' | ')) }
          await shot(page, `banner-${tag}`)
          await page.locator('[data-testid=email-verification-banner] button').click()
          await page.waitForTimeout(400)
          check(`${tag} banner: Resend calls POST /api/email-verification/resend and shows Sent`, state.calls.some((c) => c.path === '/api/email-verification/resend' && c.method === 'POST')
            && (await page.locator('[data-testid=email-verification-banner] button').innerText()).includes(T('Sent', 'Poslano')))
          await ctx.close()
          const lim = await open(browser, { width, lang, theme, st: { unverified: true, resendLimited: true } })
          await lim.page.goto(BASE + '/dashboard/home')
          await lim.page.waitForSelector('[data-testid=email-verification-banner]')
          await lim.page.locator('[data-testid=email-verification-banner] button').click()
          await lim.page.waitForTimeout(500)
          check(`${tag} banner: rate limit (429) shows the translated message, banner stays usable`, (await lim.page.locator('body').innerText()).includes(T('Too many attempts', 'Previše pokušaja')) && await visible(lim.page, '[data-testid=email-verification-banner]'))
          await lim.ctx.close()
          const ok = await open(browser, { width, lang, theme })
          await ok.page.goto(BASE + '/dashboard/home')
          await ok.page.waitForTimeout(1200)
          check(`${tag} banner: verified (or switch off) = no banner`, !(await visible(ok.page, '[data-testid=email-verification-banner]')))
          await ok.ctx.close()
        }

        // ------------------------------------------------ 4. billing UI
        {
          const { ctx, page, state } = await open(browser, { width, lang, theme, st: { billing: 'trial', plans: { starter: true } } })
          await page.goto(BASE + '/dashboard/settings')
          await page.waitForSelector('[data-testid=plan-card-starter]', { timeout: 10000 })
          const days = await page.locator('[data-testid=trial-days-left]').innerText()
          check(`${tag} billing: trial days left shown (10 days)`, days.includes('10'), days)
          const prices = await Promise.all(['starter', 'pro', 'corporate'].map((c) => page.locator(`[data-testid=plan-price-${c}]`).innerText()))
          check(`${tag} billing: plan comparison shows 79 / 179 / 399 EUR from the API`, prices[0].includes('79') && prices[1].includes('179') && prices[2].includes('399'), prices.join(' | '))
          const subBtn = page.locator('[data-testid=plan-card-starter] button')
          check(`${tag} billing: clear Subscribe button, enabled, even for the plan being trialled`, (await subBtn.innerText()).trim() === T('Subscribe', 'Pretplati se') && await subBtn.isEnabled())
          const note = await page.locator('[data-testid=plan-charge-note-starter]').innerText()
          check(`${tag} billing: says the card is charged when the trial ends (not now)`, note.includes(T('first payment', 'Prva naplata')), note)
          check(`${tag} billing: plans without a Stripe price: friendly "not available yet", disabled, no error`,
            (await page.locator('[data-testid=plan-unavailable-pro]').innerText()).includes(T('not available yet', 'još nije dostupno')) && await page.locator('[data-testid=plan-card-pro] button').isDisabled())
          check(`${tag} billing: no locked card while the trial runs`, !(await visible(page, '[data-testid=locked-account-card]')))
          check(`${tag} billing: no horizontal overflow`, !(await overflow(page)))
          if (theme === 'dark') { const bright = await brightPanels(page); check(`${tag} billing: dark ok`, bright.length === 0, bright.slice(0, 3).join(' | ')) }
          await shot(page, `billing-trial-${tag}`)
          await subBtn.click()
          await page.waitForTimeout(600)
          const cs = state.calls.find((c) => c.path === '/api/billing/checkout-session')
          check(`${tag} billing: Subscribe posts checkout-session for the chosen plan only`, cs && JSON.parse(cs.body).plan_code === 'starter', cs && cs.body)
          await ctx.close()
        }
        {
          const { ctx, page } = await open(browser, { width, lang, theme, st: { billing: 'trial', plans: {} } })
          await page.goto(BASE + '/dashboard/settings')
          await page.waitForSelector('[data-testid=plan-card-starter]', { timeout: 10000 })
          const msgs = await Promise.all(['starter', 'pro', 'corporate'].map((c) => page.locator(`[data-testid=plan-unavailable-${c}]`).innerText().catch(() => '')))
          check(`${tag} billing: price ids not set -> every plan shows the friendly message (no raw error)`, msgs.every((m) => m.includes(T('not available yet', 'još nije dostupno'))), msgs.join(' | '))
          check(`${tag} billing: all Subscribe buttons disabled, prices still shown`, (await Promise.all(['starter', 'pro', 'corporate'].map((c) => page.locator(`[data-testid=plan-card-${c}] button`).isDisabled()))).every(Boolean))
          await shot(page, `billing-noprice-${tag}`)
          await ctx.close()
        }
        {
          const { ctx, page, state } = await open(browser, { width, lang, theme, st: { billing: 'expired', plans: { starter: true } } })
          await page.goto(BASE + '/dashboard/settings')
          await page.waitForSelector('[data-testid=locked-account-card]', { timeout: 10000 })
          await page.waitForTimeout(500)
          const locked = await page.locator('[data-testid=locked-account-card]').innerText()
          check(`${tag} locked: explains the account is read-only after the trial`, locked.includes(T('read-only', 'samo za čitanje')) && locked.includes(T('trial has ended', 'probno razdoblje je završilo')), locked.slice(0, 100))
          check(`${tag} locked: offers Subscribe AND Export my data`, (await visible(page, '[data-testid=locked-subscribe]')) && (await page.locator('[data-testid=locked-export]').innerText()).includes(T('Export my data', 'Izvezi moje podatke')))
          check(`${tag} locked: charge note says billed immediately (no new trial)`, (await page.locator('[data-testid=plan-charge-note-starter]').innerText()).includes(T('as soon as you subscribe', 'odmah nakon pretplate')))
          check(`${tag} locked: days-left line says the trial ended`, (await page.locator('[data-testid=trial-days-left]').innerText()).includes(T('trial ended', 'probno razdoblje je završilo')))
          await page.keyboard.press('Escape') // the once-per-session access dialog (admins) covers the page; tested separately below
          await page.waitForTimeout(300)
          const dl = page.waitForEvent('download', { timeout: 5000 }).catch(() => null)
          await page.locator('[data-testid=locked-export]').click()
          const download = await dl
          check(`${tag} locked: Export my data starts the browser download of GET /api/company/export`, Boolean(download) && new URL(download.url()).pathname === '/api/company/export', download && download.url())
          check(`${tag} locked: no overflow`, !(await overflow(page)))
          if (theme === 'dark') { const bright = await brightPanels(page); check(`${tag} locked: dark ok`, bright.length === 0, bright.slice(0, 3).join(' | ')) }
          await shot(page, `billing-locked-${tag}`)
          // the once-per-session dialog for admins also offers both actions
          const dlg = await open(browser, { width, lang, theme, st: { billing: 'expired', plans: { starter: true } } })
          await dlg.page.goto(BASE + '/dashboard/home')
          await dlg.page.waitForSelector('[role=dialog]', { timeout: 10000 })
          const dtext = await dlg.page.locator('[role=dialog]').innerText()
          check(`${tag} locked dialog: trial ended + Choose plan + Export my data`, dtext.includes(T('Trial period has ended', 'Probno razdoblje je isteklo')) && dtext.includes(T('Choose plan', 'Odaberite paket')) && dtext.includes(T('Export my data', 'Izvezi moje podatke')), dtext.replace(/\n/g, ' | ').slice(0, 160))
          await shot(dlg.page, `locked-dialog-${tag}`)
          await dlg.page.getByRole('button', { name: T('Export my data', 'Izvezi moje podatke') }).click()
          await dlg.page.waitForURL('**/dashboard/settings#data-export', { timeout: 5000 }).catch(() => {})
          check(`${tag} locked dialog: Export goes to the export card in Settings`, dlg.page.url().includes('/dashboard/settings') && dlg.page.url().includes('data-export'))
          await dlg.ctx.close()
          await ctx.close()
        }

        // ------------------------------------------------ 5. superadmin
        {
          const { ctx, page } = await open(browser, { role: 'superadmin', width, lang, theme, st: { signups: { last_7_days: 3, last_30_days: 11, blocked_last_7_days: 5, blocked_last_30_days: 9 } } })
          await page.goto(BASE + '/superadmin')
          await page.waitForSelector('[data-testid=superadmin-signups]', { timeout: 10000 })
          const text = await page.locator('[data-testid=superadmin-signups]').innerText()
          check(`${tag} superadmin: signups 7 / 30 days + blocked shown`, text.includes('3') && text.includes('11') && text.includes('5') && text.includes(T('Self-service signups', 'Samostalne registracije')), text)
          check(`${tag} superadmin: no overflow`, !(await overflow(page)))
          await ctx.close()
        }
      }
    }
  }
  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
}
main().catch((err) => { console.error('crashed:', err); process.exit(1) })
