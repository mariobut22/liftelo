/* WARRANTIES ("JAMSTVA") UI TEST (Playwright + mocked API: mock.cjs).
 *   cd frontend && npx vite --port 5631 --strictPort &
 *   BASE=http://localhost:5631 node scripts/mobile-check/warranties-check.cjs <outDir outside repo> [width=375] [height=812] [lang=en] [theme=light|dark]
 * (exit 1 on failure; screenshots in outDir). Covers, per role (admin / technician / viewer): Home card (expiring count, soonest rows -> location
 * #warranties tab), location profile tab (URL hash, count, groups per elevator, state badges active/expiring/expired, header chip, elevator badge),
 * admin add (live end-date preview incl. month-end, validation, POST body) / edit (PUT body) / remove (DELETE, hidden afterwards, "show removed"),
 * technician + viewer read-only (no add, no row menu), notice "Warranty active on this elevator" in the New intervention dialog (only the elevator with an
 * in-force warranty), global page (filters state / location / within, persisted after reload, reset, CSV export, empty state), Ctrl+K search,
 * calendar item -> location tab, card hidden when the endpoint fails, no horizontal overflow, no page errors. theme=dark adds class "dark" and checks the
 * badges/cards are not light-on-light. */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/warranties-check', W = '375', H = '812', lang = 'en', theme = 'light'] = process.argv.slice(2)
const width = Number(W)
const height = Number(H)
const BASE = process.env.BASE || 'http://localhost:5631'
fs.mkdirSync(outDir, { recursive: true })
const T = require(`../../src/locales/${lang}/warranties.json`)
const plural = (obj, key, n) => {
  const rule = new Intl.PluralRules(lang).select(n)
  return (obj[`${key}_${rule}`] || obj[`${key}_other`]).replace('{{count}}', String(n))
}
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }

;(async () => {
  const browser = await chromium.launch()
  const tag = `${W}_${lang}_${theme}`
  async function open(role, url = '/dashboard/home') {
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
  // any CSS colour (rgb, oklch ...) -> relative luminance, resolved by the browser through a 1px canvas
  const luminance = (page, css) => page.evaluate((c) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1
    const cx = cv.getContext('2d', { willReadFrequently: true })
    cx.fillStyle = c; cx.fillRect(0, 0, 1, 1)
    const [r, g, bl] = cx.getImageData(0, 0, 1, 1).data
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl)
  }, css)

  // ================= ADMIN
  mock.resetWarranties()
  {
    const { ctx, page } = await open('admin')
    // ---- Home card
    const card = page.locator('[data-testid=warranties-card]')
    await card.waitFor()
    check('home: card shows 2 expiring (20 d and 45 d)', (await page.locator('[data-testid=warranties-expiring]').innerText()) === plural(T.home, 'expiring', 2))
    check('home: soonest rows (3 in force), first = soonest end ("Užad")', await page.locator('[data-testid=warranties-row]').count() === 3 && (await page.locator('[data-testid=warranties-row]').first().innerText()).includes('Užad'))
    check('home: amber card', (await card.getAttribute('class')).includes('border-amber-300'))
    await noOverflow(page, 'home')
    await shot(page, 'home')
    await page.locator('[data-testid=warranties-row]').first().click()
    await page.waitForURL(/\/dashboard\/locations\/1#warranties/)
    await page.locator('[data-testid=warranties-panel]').waitFor()
    check('home row -> location warranties tab selected (URL hash)', (await page.locator('#loc-tab-warranties').getAttribute('aria-selected')) === 'true')

    // ---- location tab
    check('tab count = 3 (non-removed warranties of the location)', (await page.locator('[data-testid=location-tab-warranties]').innerText()).includes('3'))
    check('grouped per elevator: Lift A (2) and Lift B (1)', await page.locator('[data-testid=elevator-warranties]').count() === 2 && await page.locator('[data-testid=elevator-warranties][data-elevator="Lift A"] [data-testid=warranty-row]').count() === 2)
    const stateOf = (id) => page.locator(`[data-testid=warranty-row][data-warranty-id="${id}"]`).getAttribute('data-state')
    check('badges: #1 active, #2 expiring soon, #3 expired', (await stateOf(1)) === 'active' && (await stateOf(2)) === 'expiring_soon' && (await stateOf(3)) === 'expired')
    const badge1 = await page.locator('[data-testid=warranty-row][data-warranty-id="1"] [data-testid=warranty-badge]').innerText()
    check('active badge shows the state and days left', badge1.includes(T.state.active) && /\d/.test(badge1), badge1)
    check('expired badge shows no days', (await page.locator('[data-testid=warranty-row][data-warranty-id="3"] [data-testid=warranty-badge]').innerText()).trim() === T.state.expired)
    check('header chip with the count', (await page.locator('[data-testid=chip-warranties]').innerText()).includes('3') && (await page.locator('[data-testid=chip-warranties]').getAttribute('data-expiring')) === '1')
    check('row shows supplier + document', (await page.locator('[data-testid=warranty-row][data-warranty-id="1"]').innerText()).includes('Yaskawa') && (await page.locator('[data-testid=warranty-row][data-warranty-id="1"]').innerText()).includes('R-2026/114'))
    await noOverflow(page, 'location tab')
    await shot(page, 'tab')
    if (theme === 'dark') {
      const bg = await page.locator('[data-testid=warranty-row][data-warranty-id="1"]').evaluate((el) => getComputedStyle(el).backgroundColor)
      const fg = await page.locator('[data-testid=warranty-row][data-warranty-id="1"] p').first().evaluate((el) => getComputedStyle(el).color)
      check('dark: row background is dark and its text light', (await luminance(page, bg)) < 0.25 && (await luminance(page, fg)) > 0.4, `${bg} / ${fg}`)
      const badgeBg = await page.locator('[data-testid=warranty-row][data-warranty-id="2"] [data-testid=warranty-badge]').evaluate((el) => getComputedStyle(el).backgroundColor)
      check('dark: amber badge background is not light', (await luminance(page, badgeBg)) < 0.35, badgeBg)
    }

    // ---- add (preview + validation + POST)
    await page.locator('[data-testid=add-warranty]').click()
    const dlg = page.locator('[data-testid=warranty-dialog]')
    await dlg.waitFor()
    await page.locator('[data-testid=warranty-save]').click()
    check('validation: empty elevator/title blocks saving, no POST', (await dlg.innerText()).includes(T.form.errors.title) && mock.warrantyPosts.length === 0)
    await page.selectOption('[data-testid=warranty-elevator]', '12')
    await page.fill('[data-testid=warranty-title]', 'Kočnica')
    await page.fill('[data-testid=warranty-installed]', '2026-01-31')
    await page.fill('[data-testid=warranty-duration]', '1')
    await page.selectOption('[data-testid=warranty-unit]', 'months')
    check('preview: 2026-01-31 + 1 month = 2026-02-28 (month-end safe)', (await page.locator('[data-testid=warranty-preview]').getAttribute('data-end')) === '2026-02-28')
    await page.fill('[data-testid=warranty-duration]', '2')
    await page.selectOption('[data-testid=warranty-unit]', 'years')
    check('preview: 2 years -> 2028-01-31', (await page.locator('[data-testid=warranty-preview]').getAttribute('data-end')) === '2028-01-31')
    await page.fill('[data-testid=warranty-duration]', '0')
    check('preview empty for an invalid duration', (await page.locator('[data-testid=warranty-preview]').getAttribute('data-end')) === '')
    await page.fill('[data-testid=warranty-duration]', '2')
    await page.fill('#warranty-supplier', 'Schindler')
    await page.fill('#warranty-document', 'INV-77')
    await page.fill('#warranty-notes', 'Napomena')
    await noOverflow(page, 'dialog')
    await shot(page, 'dialog')
    await page.locator('[data-testid=warranty-save]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-row]').length === 4)
    const post = mock.warrantyPosts[0]
    check('POST body: location, elevator, 24 months (2 years), supplier, doc, notes', post && post.location_id === 1 && post.elevator_id === 12 && post.title === 'Kočnica' && post.installed_on === '2026-01-31' && post.duration_months === 24 && post.supplier === 'Schindler' && post.document_ref === 'INV-77' && post.notes === 'Napomena', JSON.stringify(post))
    check('new row listed under Lift B', await page.locator('[data-testid=elevator-warranties][data-elevator="Lift B"] [data-testid=warranty-row]').count() === 2)
    check('tab count updated to 4', (await page.locator('[data-testid=location-tab-warranties]').innerText()).includes('4'))

    // ---- edit
    await page.locator('[data-testid=warranty-row][data-warranty-id="2"] [data-testid=warranty-menu]').click()
    await page.locator('[data-testid=warranty-edit]').click()
    await dlg.waitFor()
    check('edit: form prefilled (title, 1 year)', (await page.inputValue('[data-testid=warranty-title]')) === 'Užad' && (await page.inputValue('[data-testid=warranty-duration]')) === '1' && (await page.inputValue('[data-testid=warranty-unit]')) === 'years')
    await page.fill('[data-testid=warranty-title]', 'Užad 8 mm')
    await page.locator('[data-testid=warranty-save]').click()
    await page.waitForFunction(() => document.body.innerText.includes('Užad 8 mm'))
    const put = mock.warrantyPuts[0]
    check('PUT body for #2 with the new title and 12 months', put && put.id === 2 && put.title === 'Užad 8 mm' && put.duration_months === 12, JSON.stringify(put))

    // ---- remove (void)
    await page.locator('[data-testid=warranty-row][data-warranty-id="3"] [data-testid=warranty-menu]').click()
    await page.locator('[data-testid=warranty-remove]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-row]').length === 3)
    check('DELETE sent for #3 and the row disappears (void)', mock.warrantyDeletes.includes(3) && await page.locator('[data-testid=warranty-row][data-warranty-id="3"]').count() === 0)
    await page.locator('[data-testid=show-removed-warranties]').check()
    await page.waitForSelector('[data-testid=warranty-row][data-warranty-id="3"]')
    check('"Show removed" lists the voided row without a menu', await page.locator('[data-testid=warranty-row][data-warranty-id="3"] [data-testid=warranty-menu]').count() === 0 && (await page.locator('[data-testid=warranty-row][data-warranty-id="3"]').getAttribute('data-state')) === 'removed')
    await page.locator('[data-testid=show-removed-warranties]').uncheck()

    // ---- Elevators tab badge
    await page.locator('[data-testid=location-tab-elevators]').click()
    await page.locator('[data-testid=elevator-card]').first().waitFor()
    check('elevator card shows a warranty badge (Lift A: 2, 1 expiring)', (await page.locator('[data-testid=elevator-card][data-elevator="Lift A"] [data-testid=elevator-warranties-badge]').innerText()).includes('2'))
    await shot(page, 'elevators')

    // ---- notice in the New intervention dialog
    await page.goto(BASE + '/dashboard/locations/1', { waitUntil: 'networkidle' })
    await page.locator('[data-testid=action-new-intervention]').click()
    await page.locator('[data-testid=warranty-notice]').first().waitFor()
    const notices = page.locator('[data-testid=warranty-notice]')
    check('intervention dialog: notice for Lift A and for Lift B (the new "Kočnica" warranty is in force; the removed/expired one is not)', await notices.count() === 2 && (await notices.first().getAttribute('data-elevator')) === 'Lift A' && (await notices.last().getAttribute('data-elevator')) === 'Lift B')
    const text = await notices.first().innerText()
    check('notice names the warranty and says repair may be covered', text.includes('Frekvencijski regulator Yaskawa') && text.includes('Užad 8 mm') && text.length > 40, text)
    check('Lift A notice has two lines (two warranties in force), Lift B one', await notices.first().locator('[data-testid=warranty-notice-line]').count() === 2 && await notices.last().locator('[data-testid=warranty-notice-line]').count() === 1)
    check('expired warranty (Vrata kabine) is not mentioned', !(await notices.allInnerTexts()).join(' ').includes('Vrata kabine'))
    await shot(page, 'intervention-notice')
    await ctx.close()
  }

  // ================= GLOBAL PAGE (admin)
  mock.resetWarranties()
  {
    const { ctx, page } = await open('admin', '/dashboard/warranties')
    await page.locator('[data-testid=warranties-list]').waitFor()
    check('global page: all 4 warranties listed, total text', await page.locator('[data-testid=warranty-item]').count() === 4 && (await page.locator('[data-testid=warranties-total]').innerText()) === plural(T.page, 'total', 4))
    check('sorted: in force first (soonest end), expired last', (await page.locator('[data-testid=warranty-item]').first().getAttribute('data-warranty-id')) === '2' && (await page.locator('[data-testid=warranty-item]').last().getAttribute('data-warranty-id')) === '3')
    await noOverflow(page, 'global page')
    await shot(page, 'global')
    await page.selectOption('[data-testid=filter-state]', 'expiring')
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-item]').length === 2)
    check('state=expiring -> 2 items', await page.locator('[data-testid=warranty-item][data-state=expiring_soon]').count() === 2)
    await page.selectOption('[data-testid=filter-within]', '30')
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-item]').length === 1)
    check('within 30 days -> only the 20-day one', (await page.locator('[data-testid=warranty-item]').first().getAttribute('data-warranty-id')) === '2')
    await page.reload({ waitUntil: 'networkidle' })
    check('filters are remembered after reload (state + within)', (await page.inputValue('[data-testid=filter-state]')) === 'expiring' && (await page.inputValue('[data-testid=filter-within]')) === '30')
    await page.locator('[data-testid=reset-filters]').first().click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-item]').length === 4)
    await page.selectOption('[data-testid=filter-location]', '2')
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-item]').length === 1)
    check('location filter -> only location 2', (await page.locator('[data-testid=warranty-item]').first().getAttribute('data-warranty-id')) === '4')
    await page.selectOption('[data-testid=filter-state]', 'expired')
    await page.waitForSelector('[data-testid=warranties-empty]')
    check('empty state with reset action when nothing matches', await page.locator('[data-testid=warranties-empty] [data-testid=reset-filters]').count() === 1)
    await page.locator('[data-testid=warranties-empty] [data-testid=reset-filters]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=warranty-item]').length === 4)
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-testid=export-warranties]').click()])
    const csv = fs.readFileSync(await download.path(), 'utf8')
    check('CSV export: header + 4 rows, UTF-8 BOM, titles present', csv.charCodeAt(0) === 0xfeff && csv.trim().split('\r\n').length === 5 && csv.includes('Frekvencijski regulator Yaskawa') && csv.includes(T.csv.title), download.suggestedFilename())
    await page.locator('[data-testid=warranty-item]').first().click()
    await page.waitForURL(/\/dashboard\/locations\/\d+#warranties/)
    check('item opens the location warranties tab', (await page.locator('#loc-tab-warranties').getAttribute('aria-selected')) === 'true')
    await ctx.close()
  }

  // ================= SEARCH + CALENDAR (admin)
  {
    const { ctx, page } = await open('admin')
    await page.keyboard.press('Control+k')
    await page.fill('[data-testid=global-search-input]', 'Yaskawa')
    await page.waitForSelector('[data-testid=global-search-option]')
    const opt = page.locator('[data-testid=global-search-option]', { hasText: 'Frekvencijski' })
    check('Ctrl+K search finds the warranty by title/supplier', await opt.count() === 1, await page.locator('[data-testid=global-search]').innerText())
    await opt.click()
    await page.waitForURL(/\/dashboard\/locations\/1#warranties/)
    check('search result opens the location warranties tab', (await page.locator('#loc-tab-warranties').getAttribute('aria-selected')) === 'true')

    await page.goto(BASE + '/dashboard/calendar', { waitUntil: 'networkidle' })
    let found = false
    for (let i = 0; i < 4 && !found; i += 1) {
      if (await page.locator('[data-testid=cal-item][data-kind=warranty]').count()) { found = true; break }
      await page.getByRole('button', { name: /next|sljede/i }).first().click()
      await page.waitForTimeout(300)
      await page.waitForLoadState('networkidle')
    }
    check('calendar shows a warranty expiry item', found)
    if (found) {
      await shot(page, 'calendar')
      await page.locator('[data-testid=cal-item][data-kind=warranty]').first().click()
      await page.waitForURL(/\/dashboard\/locations\/\d+#warranties/)
      check('calendar item opens the location warranties tab', (await page.locator('#loc-tab-warranties').getAttribute('aria-selected')) === 'true')
    }
    await ctx.close()
  }

  // ================= READ-ONLY ROLES
  for (const role of ['technician', 'viewer']) {
    mock.resetWarranties()
    const { ctx, page } = await open(role)
    await page.locator('[data-testid=warranties-card]').waitFor()
    check(`${role}: Home card visible`, await page.locator('[data-testid=warranties-row]').count() === 3)
    await page.goto(BASE + '/dashboard/locations/1#warranties', { waitUntil: 'networkidle' })
    await page.locator('[data-testid=warranty-row]').first().waitFor()
    check(`${role}: sees the warranties, no add button, no row menu, no "show removed"`, await page.locator('[data-testid=warranty-row]').count() === 3 && await page.locator('[data-testid=add-warranty]').count() === 0 && await page.locator('[data-testid=warranty-menu]').count() === 0 && await page.locator('[data-testid=show-removed-warranties]').count() === 0)
    await noOverflow(page, `${role} tab`)
    await shot(page, `${role}-tab`)
    if (role === 'technician') {
      await page.locator('[data-testid=action-new-intervention]').click()
      await page.locator('[data-testid=warranty-notice]').first().waitFor()
      check('technician: notice in the intervention dialog', await page.locator('[data-testid=warranty-notice]').count() === 1)
    } else {
      check('viewer: no "new intervention" action', await page.locator('[data-testid=action-new-intervention]').count() === 0)
    }
    await page.goto(BASE + '/dashboard/warranties', { waitUntil: 'networkidle' })
    check(`${role}: global page readable`, await page.locator('[data-testid=warranty-item]').count() === 4)
    await ctx.close()
  }

  // ================= FAILURE: Home card hidden, location profile keeps working
  {
    mock.resetWarranties()
    mock.setWarrantiesFail(true)
    const { ctx, page } = await open('admin')
    await page.waitForTimeout(800)
    check('endpoint failing: no Home card, page works', await page.locator('[data-testid=warranties-card]').count() === 0)
    await page.goto(BASE + '/dashboard/locations/1#warranties', { waitUntil: 'networkidle' })
    check('endpoint failing: location profile still renders (empty warranties state)', await page.locator('[data-testid=location-header]').count() === 1)
    mock.setWarrantiesFail(false)
    await ctx.close()
  }

  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
