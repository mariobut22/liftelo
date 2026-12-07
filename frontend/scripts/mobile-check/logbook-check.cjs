/* SERVICE LOGBOOK ("SERVISNA KNJIZICA") UI TEST (Playwright + mocked API: mock.cjs).
 *   cd frontend && npx vite --port 5641 --strictPort &
 *   BASE=http://localhost:5641 NODE_PATH=$(npm root -g) node scripts/mobile-check/logbook-check.cjs <outDir outside repo> [width=375] [height=812] [lang=en] [theme=light|dark]
 * (exit 1 on failure; screenshots in outDir). Covers, per role (admin / technician / viewer): the page /dashboard/elevators/:id/logbook (header, status
 * banner derived from the nearest expiry, 6 deadline cards, 9 tabs with counts, ARIA tabs), records (state badges, "replaced by a newer record" hidden
 * behind a toggle), admin add of every record type (live "valid until" preview incl. month-end, validation, POST body), void + "show removed",
 * technician = replaced parts only (own parts only can be removed), viewer = read only, PDF button (href, opens the PDF request), links from the
 * location profile and from Ctrl+K search (record hit opens the right tab, row highlighted), Home card, error / not found state with retry,
 * no horizontal overflow, no page errors. theme=dark adds class "dark" and checks the banner is not light-on-light. */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/logbook-check', W = '375', H = '812', lang = 'en', theme = 'light'] = process.argv.slice(2)
const width = Number(W)
const height = Number(H)
const BASE = process.env.BASE || 'http://localhost:5641'
fs.mkdirSync(outDir, { recursive: true })
const T = require(`../../src/locales/${lang}/logbook.json`)
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
const rmsLabelOf = (dt) => `RMS ${String(dt.getMonth() + 1).padStart(2, '0')}/${String(dt.getFullYear()).slice(2)}` // "RMS MM/YY" of the effective date's month
const daysFromNow = (n) => { const dt = new Date(); dt.setDate(dt.getDate() + n); return dt }
const ymd = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`

;(async () => {
  const browser = await chromium.launch()
  const tag = `${W}_${lang}_${theme}`
  async function open(role, url = '/dashboard/elevators/11/logbook') {
    mock.setAuthed(true)
    mock.setLanguage(lang)
    const ctx = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: 1, isMobile: width < 1024, hasTouch: width < 1024, acceptDownloads: true,
      userAgent: width < 1024 ? devices['iPhone 13'].userAgent : undefined,
    })
    await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
    if (theme === 'dark') await ctx.addInitScript(() => localStorage.setItem('liftelo-theme', 'dark'))
    await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.tsqd-parent-container{display:none!important}'
      document.head.appendChild(style)
    }))
    await ctx.route('**/api/**', (route) => mock.handle(route, role))
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
    page.on('dialog', (dialog) => dialog.accept())
    await page.goto(BASE + url, { waitUntil: 'networkidle' })
    return { ctx, page }
  }
  const noOverflow = async (page, name) => {
    const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(`${name}: no horizontal overflow`, o <= 1, String(o))
  }
  const shot = (page, name) => page.screenshot({ path: path.join(outDir, `${tag}_${name}.png`) })
  const luminance = (page, css) => page.evaluate((c) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1
    const cx = cv.getContext('2d', { willReadFrequently: true })
    cx.fillStyle = c; cx.fillRect(0, 0, 1, 1)
    const [r, g, bl] = cx.getImageData(0, 0, 1, 1).data
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl)
  }, css)
  const tab = (page, id) => page.locator(`[data-testid=logbook-tab-${id}]`)
  const count = async (page, id) => Number(await page.locator(`[data-testid=logbook-count-${id}]`).innerText())

  // ================= ADMIN
  mock.resetRecords()
  mock.resetWarranties()
  {
    const { ctx, page } = await open('admin')
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('header: elevator label', (await page.locator('[data-testid=logbook-title]').innerText()) === 'Lift A')
    const logbookElevatorId = await page.locator('[data-testid=logbook-page]').getAttribute('data-elevator-id')
    check('header: stable elevator ID shown next to the serial number ("Elevator ID #id" / "ID dizala #id", translated)', (await page.locator('[data-testid=logbook-header]').innerText()).includes(T.meta.elevatorId.replace('{{id}}', logbookElevatorId)), logbookElevatorId)
    check('header: title "Service logbook" and back link to the location', (await page.locator('[data-testid=logbook-back]').getAttribute('href')).includes('/dashboard/locations/1'))
    const banner = page.locator('[data-testid=logbook-banner]')
    check('banner: role=status, state expired (extinguisher expired 10 d ago)', (await banner.getAttribute('role')) === 'status' && (await banner.getAttribute('data-state')) === 'expired')
    check('banner: text matches state', (await banner.innerText()).includes(T.banner.expired))
    check('deadline cards: 6 shown', await page.locator('[data-testid^=deadline-]:not([data-testid=deadline-rms-state])').count() === 6)
    check('deadline annual: expiring badge', (await page.locator('[data-testid=deadline-annual] [data-testid=record-badge]').getAttribute('data-state')) === 'expiring')
    check('deadline extinguishers: 2 devices', (await page.locator('[data-testid=deadline-extinguishers]').innerText()).includes('2'))
    check('deadline RMS: state chip due soon', (await page.locator('[data-testid=deadline-rms-state]').getAttribute('data-state')) === 'due_soon')
    // RMS label "RMS MM/YY" (same in en and hr): next-due month, last RMS, and every row of the RMS history
    const rmsCard = await page.locator('[data-testid=deadline-rms]').innerText()
    const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0)
    check('deadline RMS: next due month as "RMS MM/YY" next to the due date', rmsCard.includes(`${rmsLabelOf(monthEnd)} · `) && /\d{4}/.test(rmsCard), rmsCard)
    check('deadline RMS: last RMS shown as "RMS MM/YY · date"', rmsCard.includes(rmsLabelOf(daysFromNow(-20)) + ' · '), rmsCard)
    const counts = {}
    for (const id of ['inspections', 'fire_extinguishers', 'replaced_parts', 'other', 'rms', 'interventions', 'findings', 'work_orders', 'warranties']) counts[id] = await count(page, id)
    check('tab counts', JSON.stringify(counts) === JSON.stringify({ inspections: 2, fire_extinguishers: 2, replaced_parts: 2, other: 1, rms: 2, interventions: 1, findings: 1, work_orders: 1, warranties: 2 }), JSON.stringify(counts))
    check('tabs: ARIA tablist + selected tab', (await page.locator('[role=tablist]').count()) === 1 && (await tab(page, 'inspections').getAttribute('aria-selected')) === 'true')
    // inspections: superseded hidden by default
    check('inspections: 1 row (older annual is replaced and hidden)', await page.locator('[role=tabpanel] [data-testid=record-row]').count() === 1)
    check('inspections: result badge', await page.locator('[role=tabpanel] [data-testid=record-result-badge]').first().getAttribute('data-result') === 'passed')
    await page.locator('[data-testid=show-superseded]').check()
    check('inspections: toggle shows the replaced one (2 rows, badge "replaced")', await page.locator('[role=tabpanel] [data-testid=record-row]').count() === 2 && (await page.locator('[role=tabpanel] [data-testid=record-row][data-state=superseded]').count()) === 1)
    await page.locator('[data-testid=show-superseded]').uncheck()
    await noOverflow(page, 'admin logbook')
    await shot(page, 'admin_top')
    // keyboard on tabs
    await tab(page, 'inspections').focus()
    await page.keyboard.press('ArrowRight')
    check('tabs: ArrowRight moves to the next tab', (await tab(page, 'fire_extinguishers').getAttribute('aria-selected')) === 'true')
    await page.keyboard.press('End')
    check('tabs: End = last tab', (await tab(page, 'warranties').getAttribute('aria-selected')) === 'true')
    await page.keyboard.press('Home')
    check('tabs: Home = first tab', (await tab(page, 'inspections').getAttribute('aria-selected')) === 'true')
    // deadline card opens its section
    await page.locator('[data-testid=deadline-extinguishers]').click()
    check('deadline card opens the extinguisher section (2 rows)', (await tab(page, 'fire_extinguishers').getAttribute('aria-selected')) === 'true' && await page.locator('[role=tabpanel] [data-testid=record-row]').count() === 2)
    check('extinguishers: one expired badge', await page.locator('[role=tabpanel] [data-testid=record-row][data-state=expired]').count() === 1)
    // history tabs
    for (const [id, sel] of [['rms', 'logbook-rms-row'], ['interventions', 'logbook-intervention-row'], ['findings', 'logbook-finding-row'], ['work_orders', 'logbook-workorder-row'], ['warranties', 'logbook-warranty-row']]) {
      await tab(page, id).click()
      check(`history tab ${id}: rows render`, await page.locator(`[role=tabpanel] [data-testid=${sel}]`).count() >= 1)
    }
    await tab(page, 'rms').click()
    const rmsLabels = await page.locator('[role=tabpanel] [data-testid=logbook-rms-label]').allInnerTexts()
    check('RMS history: every row starts with "RMS MM/YY · " + the date of that RMS', rmsLabels.length === 2 && rmsLabels[0].startsWith(rmsLabelOf(daysFromNow(-20)) + ' · ') && rmsLabels[1].startsWith(rmsLabelOf(daysFromNow(-50)) + ' · ') && rmsLabels.every((x) => /^RMS \d{2}\/\d{2} · \S/.test(x)), JSON.stringify(rmsLabels))
    await noOverflow(page, 'admin history tab')
    // ---- add: annual inspection (live preview, month-end safe)
    await tab(page, 'inspections').click()
    await page.locator('[data-testid=add-record]').first().click()
    const dlg = page.locator('[data-testid=record-dialog]')
    await dlg.waitFor()
    check('dialog: 5 type options for admin', await dlg.locator('label[data-testid^=record-type-]').count() === 5)
    check('dialog: preselected type = annual inspection (current tab)', await dlg.locator('[data-testid=record-type-annual_inspection] input').isChecked())
    await dlg.locator('[data-testid=record-performed]').fill('2024-02-29')
    check('dialog: preview valid until 2025-02-28 (month-end)', (await dlg.locator('[data-testid=record-preview]').getAttribute('data-valid-until')) === '2025-02-28')
    check('dialog: annual has no valid-until input', await dlg.locator('[data-testid=record-valid-until]').count() === 0)
    await shot(page, 'admin_dialog_annual')
    await noOverflow(page, 'admin dialog')
    await dlg.locator('[data-testid=record-result]').selectOption('passed_with_remarks')
    await dlg.locator('[data-testid=record-by]').fill('Inspekt d.o.o.')
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('annual POST body (type, date, result, no valid_until)', mock.recordPosts.length === 1 && mock.recordPosts[0].record_type === 'annual_inspection' && mock.recordPosts[0].performed_on === '2024-02-29' && mock.recordPosts[0].result === 'passed_with_remarks' && !mock.recordPosts[0].valid_until && mock.recordPosts[0].elevator_id === 11)
    check('inspections count 3 after add', (await count(page, 'inspections')) === 3)
    // ---- add: extraordinary inspection
    await page.locator('[data-testid=add-record]').first().click()
    await dlg.waitFor()
    await dlg.locator('[data-testid=record-type-extraordinary_inspection]').click()
    check('dialog: extraordinary has optional valid-until', await dlg.locator('[data-testid=record-valid-until]').count() === 1)
    await dlg.locator('[data-testid=record-performed]').fill('2026-06-01')
    await dlg.locator('[data-testid=record-valid-until]').fill('2026-05-01')
    await dlg.locator('[data-testid=record-save]').click()
    check('validation: valid-until before performed date is rejected (no POST)', mock.recordPosts.length === 1)
    await dlg.locator('[data-testid=record-valid-until]').fill('2027-06-01')
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('extraordinary POST body', mock.recordPosts.length === 2 && mock.recordPosts[1].record_type === 'extraordinary_inspection' && mock.recordPosts[1].valid_until === '2027-06-01')
    // ---- add: fire extinguisher (title + valid until required)
    await tab(page, 'fire_extinguishers').click()
    await page.locator('[data-testid=add-record]').first().click()
    await dlg.waitFor()
    check('dialog: preselected type = fire extinguisher', await dlg.locator('[data-testid=record-type-fire_extinguisher] input').isChecked())
    await dlg.locator('[data-testid=record-save]').click()
    check('validation: extinguisher needs a name and a valid-until date (no POST)', mock.recordPosts.length === 2 && (await dlg.locator('.text-rose-600').count()) >= 2)
    await dlg.locator('[data-testid=record-title]').fill('Aparat S6')
    await dlg.locator('[data-testid=record-identifier]').fill('SN-1')
    await dlg.locator('[data-testid=record-valid-until]').fill(ymd(new Date(Date.now() + 400 * 864e5)))
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('extinguisher POST body', mock.recordPosts.length === 3 && mock.recordPosts[2].title === 'Aparat S6' && mock.recordPosts[2].identifier === 'SN-1' && Boolean(mock.recordPosts[2].valid_until))
    check('extinguishers count 3 after add', (await count(page, 'fire_extinguishers')) === 3)
    // ---- add: replaced part + other
    await tab(page, 'replaced_parts').click()
    await page.locator('[data-testid=add-record]').first().click()
    await dlg.waitFor()
    await dlg.locator('[data-testid=record-title]').fill('Pogonski remen')
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('replaced part POST body (no valid_until)', mock.recordPosts.length === 4 && mock.recordPosts[3].record_type === 'replaced_part' && !mock.recordPosts[3].valid_until)
    await tab(page, 'other').click()
    await page.locator('[data-testid=add-record]').first().click()
    await dlg.waitFor()
    await dlg.locator('[data-testid=record-title]').fill('Mjerenje otpora')
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('other POST body', mock.recordPosts.length === 5 && mock.recordPosts[4].record_type === 'other' && mock.recordPosts[4].title === 'Mjerenje otpora')
    // ---- void + show removed
    const before = await page.locator('[role=tabpanel] [data-testid=record-row]').count()
    await page.locator('[role=tabpanel] [data-testid=record-menu]').first().click()
    await page.locator('[data-testid=record-remove]').click()
    await page.waitForFunction((n) => document.querySelectorAll('[role=tabpanel] [data-testid=record-row]').length === n, before - 1)
    check('void: DELETE sent and row gone', mock.recordDeletes.length === 1 && await page.locator('[role=tabpanel] [data-testid=record-row]').count() === before - 1)
    await page.locator('[data-testid=show-removed-records]').check()
    await page.waitForFunction((n) => document.querySelectorAll('[role=tabpanel] [data-testid=record-row]').length === n, before)
    check('show removed: the removed row is back with state "removed"', await page.locator('[role=tabpanel] [data-testid=record-row][data-state=removed]').count() === 1)
    await shot(page, 'admin_removed')
    // ---- PDF
    const pdf = page.locator('[data-testid=export-pdf]')
    const href = await pdf.getAttribute('href')
    check('pdf: link targets /api/elevators/11/logbook/pdf with the language', href.includes('/api/elevators/11/logbook/pdf') && href.includes(`lang=${lang}`), href)
    const [popup] = await Promise.all([ctx.waitForEvent('page'), pdf.click()])
    await popup.waitForLoadState().catch(() => {})
    check('pdf: click requests the PDF', mock.pdfRequests.length >= 1, mock.pdfRequests.join(','))
    await popup.close().catch(() => {})
    await ctx.close()
  }

  // ================= ADMIN: deep links, entry points, Home
  mock.resetRecords()
  {
    const { ctx, page } = await open('admin', '/dashboard/home')
    const card = page.locator('[data-testid=records-card]')
    await card.waitFor()
    check('home: card shows 1 expired (extinguisher)', await card.getAttribute('data-expired') === '1' && await card.getAttribute('data-expiring') === '1')
    check('home: urgent rows (expired + expiring)', await page.locator('[data-testid=records-row]').count() === 2)
    await noOverflow(page, 'home')
    await shot(page, 'home')
    await page.locator('[data-testid=records-row]').first().click()
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('home row opens the logbook with the record highlighted in the right tab', page.url().includes('/elevators/11/logbook') && await page.locator('[data-testid=record-row][data-highlight=true]').count() === 1)
    // location profile -> logbook
    await page.goto(BASE + '/dashboard/locations/1#elevators', { waitUntil: 'networkidle' })
    const link = page.locator('[data-testid=elevator-logbook-link]').first()
    await link.waitFor()
    check('location profile: elevator card has a logbook link', (await link.getAttribute('href')) === '/dashboard/elevators/11/logbook')
    await noOverflow(page, 'location profile')
    await link.click()
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('link opens the logbook of that elevator', (await page.locator('[data-testid=logbook-title]').innerText()) === 'Lift A')
    // back link returns to the elevators tab
    await page.locator('[data-testid=logbook-back]').click()
    await page.waitForURL(/\/dashboard\/locations\/1/)
    check('back link returns to the location', page.url().includes('/dashboard/locations/1'))
    // global search: elevator hit -> logbook, record hit -> logbook with the record open
    await page.keyboard.press('Control+k')
    const input = page.locator('[role=dialog] input').first()
    await input.fill('Lift A')
    await page.locator('[role=option]').first().waitFor()
    await page.locator('[role=option]').first().click()
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('search: elevator hit opens the logbook', /\/dashboard\/elevators\/\d+\/logbook/.test(page.url()))
    await page.keyboard.press('Control+k')
    await page.locator('[role=dialog] input').first().fill('Aparat CO2')
    await page.locator('[role=option]').first().waitFor()
    await page.locator('[role=option]').first().click()
    await page.locator('[data-testid=record-row][data-highlight=true]').waitFor()
    check('search: record hit opens the extinguisher tab with the record highlighted', (await tab(page, 'fire_extinguishers').getAttribute('aria-selected')) === 'true' && (await page.locator('[data-testid=record-row][data-highlight=true]').getAttribute('data-record-id')) === '4')
    await shot(page, 'admin_highlight')
    // unknown elevator
    await page.goto(BASE + '/dashboard/elevators/999/logbook', { waitUntil: 'networkidle' })
    check('unknown elevator: not-found state', await page.locator('[data-testid=logbook-error]').count() === 1 && (await page.locator('[data-testid=logbook-error]').innerText()).includes(T.page.notFound))
    // failure + retry
    mock.setRecordsFail(true)
    await page.goto(BASE + '/dashboard/elevators/11/logbook', { waitUntil: 'networkidle' })
    check('endpoint failure: error state with retry', await page.locator('[data-testid=logbook-retry]').count() === 1)
    await shot(page, 'error')
    mock.setRecordsFail(false)
    await page.locator('[data-testid=logbook-retry]').click()
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('retry loads the logbook', true)
    mock.setRecordsFail(true)
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    check('home: card hidden when the summary fails', await page.locator('[data-testid=records-card]').count() === 0)
    mock.setRecordsFail(false)
    // empty logbook (elevator 12 has no records)
    await page.goto(BASE + '/dashboard/elevators/12/logbook', { waitUntil: 'networkidle' })
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('empty elevator: banner state "none" and empty state with add hint', (await page.locator('[data-testid=logbook-banner]').getAttribute('data-state')) === 'none' && await page.locator("[data-testid^=logbook-empty-]").count() === 1)
    await noOverflow(page, 'empty logbook')
    await shot(page, 'empty')
    await ctx.close()
  }

  // ================= DARK: banner must not be light-on-light
  if (theme === 'dark') {
    mock.resetRecords()
    const { ctx, page } = await open('admin')
    await page.locator('[data-testid=logbook-banner]').waitFor()
    const bg = await page.locator('[data-testid=logbook-banner]').evaluate((el) => getComputedStyle(el).backgroundColor)
    const fg = await page.locator('[data-testid=logbook-banner]').evaluate((el) => getComputedStyle(el).color)
    const lb = await luminance(page, bg)
    const lf = await luminance(page, fg)
    check('dark: banner is not a light surface with light text', !(lb > 0.5 && lf > 0.5) && Math.abs(lb - lf) > 0.1, `bg=${lb.toFixed(2)} fg=${lf.toFixed(2)}`)
    const cardBg = await page.locator('[data-testid=deadline-annual]').evaluate((el) => getComputedStyle(el).backgroundColor)
    check('dark: deadline cards are dark surfaces', (await luminance(page, cardBg)) < 0.4)
    await ctx.close()
  }

  // ================= TECHNICIAN: replaced parts only, own parts only removable
  mock.resetRecords()
  {
    const { ctx, page } = await open('technician')
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('technician: sees the whole logbook (banner, deadlines, 9 tabs)', await page.locator('[data-testid=logbook-banner]').count() === 1 && await page.locator('[role=tab]').count() === 9)
    check('technician: no "show removed" toggle', await page.locator('[data-testid=show-removed-records]').count() === 0)
    check('technician: inspections tab has no remove menu', await page.locator('[role=tabpanel] [data-testid=record-menu]').count() === 0)
    await tab(page, 'replaced_parts').click()
    check('technician: replaced parts tab: remove menu only on own part (1 of 2)', await page.locator('[role=tabpanel] [data-testid=record-row]').count() === 2 && await page.locator('[role=tabpanel] [data-testid=record-menu]').count() === 1)
    await page.locator('[data-testid=add-record]').first().click()
    const dlg = page.locator('[data-testid=record-dialog]')
    await dlg.waitFor()
    check('technician: dialog offers only "replaced part"', await dlg.locator('label[data-testid^=record-type-]').count() === 1 && await dlg.locator('[data-testid=record-type-replaced_part]').count() === 1)
    await dlg.locator('[data-testid=record-title]').fill('Ležaj')
    await dlg.locator('[data-testid=record-save]').click()
    await dlg.waitFor({ state: 'detached' })
    check('technician: replaced part POST', mock.recordPosts.length === 1 && mock.recordPosts[0].record_type === 'replaced_part')
    check('technician: new part appears (3) and is removable (2 menus)', (await count(page, 'replaced_parts')) === 3 && await page.locator('[role=tabpanel] [data-testid=record-menu]').count() === 2)
    await page.locator('[role=tabpanel] [data-testid=record-menu]').first().click()
    await page.locator('[data-testid=record-remove]').click()
    await page.waitForFunction(() => document.querySelectorAll('[role=tabpanel] [data-testid=record-row]').length === 2)
    check('technician: removed own part (DELETE)', mock.recordDeletes.length === 1)
    await tab(page, 'fire_extinguishers').click()
    check('technician: extinguisher tab: no add button', await page.locator('[role=tabpanel] [data-testid=add-record]').count() === 0)
    await noOverflow(page, 'technician logbook')
    await shot(page, 'technician')
    await ctx.close()
  }

  // ================= VIEWER: read only
  mock.resetRecords()
  {
    const { ctx, page } = await open('viewer')
    await page.locator('[data-testid=logbook-page]').waitFor()
    check('viewer: no add button, no remove menu', await page.locator('[data-testid=add-record]').count() === 0 && await page.locator('[data-testid=record-menu]').count() === 0)
    await tab(page, 'replaced_parts').click()
    check('viewer: replaced parts listed without menus', await page.locator('[role=tabpanel] [data-testid=record-row]').count() === 2 && await page.locator('[role=tabpanel] [data-testid=record-menu]').count() === 0)
    check('viewer: PDF export is available', await page.locator('[data-testid=export-pdf]').count() === 1)
    await noOverflow(page, 'viewer logbook')
    await shot(page, 'viewer')
    await ctx.close()
  }

  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed (${tag})`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
