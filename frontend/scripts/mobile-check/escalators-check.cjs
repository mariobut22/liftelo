/* ESCALATORS UI TEST - Playwright + mocked API (mock.cjs: addEscalator() puts the escalator "Esk 1" next to "Lift A" / "Lift B" in location 1).
 *   cd frontend && npx vite --port 5651 --strictPort &
 *   BASE=http://localhost:5651 NODE_PATH=$(npm root -g) node scripts/mobile-check/escalators-check.cjs <outDir outside repo> [width=375] [height=812] [lang=en] [theme=light|dark]
 * (exit 1 on failure; screenshots in outDir). Covers (admin): location profile with a mixed list ("Elevators and escalators" tab, type badges on every
 * card, escalator card without a "dizalo" wording), separate "Add elevator" / "Add escalator" actions (toolbar + overflow menu), the add dialog adapted to
 * the type (escalator: no control / door / lock / key fields; POST body carries unit_type), edit dialog of an escalator ("Unit ID"), New RMS from the
 * escalator card (units wording, the escalator preselected), the escalator service logbook (escalator title, "Unit ID #", badge, no control / door / lock
 * fields), and an elevator-only location keeps the old wording (no badges, "Elevators" tab). Viewer: no add buttons. No overflow, no page errors.
 * Hardcoded "dizalo/elevator" text for an escalator must not appear: the escalator card and logbook are scanned (hr: /dizal/i, en: /\belevator/i). */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/escalators-check', W = '375', H = '812', lang = 'en', theme = 'light'] = process.argv.slice(2)
const width = Number(W)
const height = Number(H)
const BASE = process.env.BASE || 'http://localhost:5651'
fs.mkdirSync(outDir, { recursive: true })
const L = require(`../../src/locales/${lang}/locations.json`).locationDetail
const LB = require(`../../src/locales/${lang}/logbook.json`)
const CM = require(`../../src/locales/${lang}/common.json`)
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
const word = lang === 'hr' ? /dizal/i : /\belevator/i // wording that must NOT appear in text about an escalator

;(async () => {
  const browser = await chromium.launch()
  const tag = `${W}_${lang}_${theme}`
  async function open(role, url) {
    mock.setAuthed(true)
    mock.setLanguage(lang)
    const ctx = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: 1, isMobile: width < 1024, hasTouch: width < 1024,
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
  const shot = (page, name) => page.screenshot({ path: path.join(outDir, `${tag}_${name}.png`), fullPage: true })
  const elevatorsTab = (page) => page.getByRole('tab', { name: new RegExp('^' + (lang === 'en' ? 'Elevators' : 'Dizala')) })
  const card = (page, label) => page.locator(`[data-testid=elevator-card][data-elevator="${label}"]`)

  // ================= ADMIN, location 1 = two elevators + one escalator
  mock.addEscalator()
  {
    const { ctx, page } = await open('admin', '/dashboard/locations/1#elevators')
    await page.getByTestId('location-header').waitFor({ timeout: 15000 })
    await page.waitForTimeout(400)
    const tabName = await page.getByRole('tab').nth(1).innerText()
    check('mixed location: tab uses the mixed wording (locale tabs.elevators_mixed)', tabName.startsWith(L.tabs.elevators_mixed), tabName)
    check('three unit cards', (await page.locator('[data-testid=elevator-card]').count()) === 3)
    check('escalator card: data-unit-type=escalator, badge "Escalator"', (await card(page, 'Esk 1').getAttribute('data-unit-type')) === 'escalator'
      && (await card(page, 'Esk 1').getByTestId('unit-type-badge').innerText()).includes(CM.units.escalator))
    check('mixed list: elevator cards also show a type badge "Elevator"', (await card(page, 'Lift A').getByTestId('unit-type-badge').innerText()).includes(CM.units.elevator))
    check('escalator card text has no elevator wording', !word.test(await card(page, 'Esk 1').innerText()), (await card(page, 'Esk 1').innerText()).replace(/\n/g, ' | '))
    check('add buttons: "Add elevator" and "Add escalator"', (await page.getByTestId('add-elevator').innerText()).includes(L.addElevator) && (await page.getByTestId('add-escalator').innerText()).includes(L.addElevator_escalator))
    await noOverflow(page, 'mixed list')
    await shot(page, '1-mixed-list')

    // ---- add escalator dialog
    await page.getByTestId('add-escalator').click()
    const dlg = page.getByTestId('unit-form-dialog')
    await dlg.waitFor({ timeout: 5000 })
    check('add escalator dialog: type escalator, title "Add escalator", text without elevator wording', (await dlg.getAttribute('data-unit-type')) === 'escalator'
      && (await dlg.innerText()).includes(L.addElevator_escalator) && !word.test(await dlg.innerText()), (await dlg.innerText()).replace(/\n/g, ' | ').slice(0, 200))
    check('add escalator dialog: only label, serial number and comment (3 inputs, no control / door / lock / key)', (await dlg.locator('input').count()) === 3)
    await noOverflow(page, 'add escalator dialog')
    await shot(page, '2-add-escalator')
    await dlg.locator('input').first().fill('Esk 2')
    await dlg.locator('input').nth(1).fill('SN-ESK-2')
    mock.elevatorPosts.length = 0
    await dlg.locator('button[type=submit]').click()
    await page.waitForTimeout(600)
    const post = mock.elevatorPosts[0]
    check('POST body: unit_type escalator, label, serial', post && post.body.unit_type === 'escalator' && post.body.label === 'Esk 2' && post.body.serial_number === 'SN-ESK-2' && post.location_id === 1, JSON.stringify(post))
    check('dialog closes after saving', (await dlg.count()) === 0)
    // ---- add elevator dialog (full form, unit_type elevator)
    await page.getByTestId('add-elevator').click()
    await dlg.waitFor({ timeout: 5000 })
    check('add elevator dialog: type elevator, original title, 7 inputs', (await dlg.getAttribute('data-unit-type')) === 'elevator' && (await dlg.innerText()).includes(L.addElevator) && (await dlg.locator('input').count()) === 7)
    await dlg.locator('input').first().fill('Lift C')
    mock.elevatorPosts.length = 0
    await dlg.locator('button[type=submit]').click()
    await page.waitForTimeout(600)
    check('POST body of an elevator: unit_type elevator', mock.elevatorPosts[0] && mock.elevatorPosts[0].body.unit_type === 'elevator' && mock.elevatorPosts[0].body.label === 'Lift C', JSON.stringify(mock.elevatorPosts[0]))

    // ---- overflow menu has both add actions
    const more = page.getByTestId('location-more')
    if (await more.isVisible().catch(() => false)) {
      await more.click()
      check('overflow menu: add elevator + add escalator', (await page.getByTestId('menu-add-elevator').count()) === 1 && (await page.getByTestId('menu-add-escalator').count()) === 1)
      await page.getByTestId('menu-add-escalator').click()
      await dlg.waitFor({ timeout: 5000 })
      check('menu "add escalator" opens the escalator dialog', (await dlg.getAttribute('data-unit-type')) === 'escalator')
      await page.keyboard.press('Escape')
      await dlg.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    }

    // ---- edit escalator
    await page.getByRole('button', { name: L.actions.elevatorActions.replace('{{label}}', 'Esk 1') }).click()
    await page.getByRole('menuitem', { name: CM.actions.edit }).click()
    await dlg.waitFor({ timeout: 5000 })
    const idLine = await page.getByTestId('elevator-id-line').innerText()
    check('edit escalator: title "Edit escalator", Unit ID #13, 3 inputs, no elevator wording', (await dlg.innerText()).includes(L.editElevator_escalator) && idLine.includes('13') && (await dlg.locator('input').count()) === 3 && !word.test(await dlg.innerText()), (await dlg.innerText()).replace(/\n/g, ' | ').slice(0, 250))
    await shot(page, '3-edit-escalator')
    await page.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})

    // ---- New RMS from the escalator card
    await card(page, 'Esk 1').getByRole('button', { name: L.actions.newRms }).click()
    const rms = page.getByTestId('rms-form-page') // the RMS form is a page (no longer a dialog)
    await rms.waitFor({ timeout: 5000 })
    await page.waitForTimeout(500)
    const rmsText = await rms.innerText()
    check('New RMS dialog for the escalator: lists "Esk 1"', rmsText.includes('Esk 1'), rmsText.replace(/\n/g, ' | ').slice(0, 300))
    const escRow = rms.locator('div.rounded-xl').filter({ hasText: 'Esk 1' }).first()
    const escOptions = (await escRow.locator('option').allInnerTexts()).join(' | ')
    check('New RMS dialog: the escalator row has escalator status wording and a badge, no elevator wording', (await escRow.count()) === 1 && /scalator|skalator/.test(escOptions) && !word.test(escOptions) && (await escRow.getByTestId('unit-type-badge').count()) === 1, escOptions)
    const rest = rmsText.split('\n').filter((x) => !/Repair required|Elevator operational|Elevator not|Popravak|Dizalo/i.test(x)).join(' ')
    check('New RMS dialog (mixed location): headings and hints use unit wording', !word.test(rest.replace(/Lift [ABC]/g, '')), (rest.match(new RegExp('.{0,50}' + word.source + '.{0,50}', 'i')) || [''])[0])
    await noOverflow(page, 'RMS dialog')
    await shot(page, '4-rms-dialog')
    await page.keyboard.press('Escape')
    await ctx.close()
  }

  // ================= logbook of the escalator
  {
    mock.resetRecords && mock.resetRecords()
    const { ctx, page } = await open('admin', `/dashboard/elevators/${mock.ESCALATOR_ID}/logbook`)
    await page.locator('[data-testid=logbook-page]').waitFor({ timeout: 15000 })
    await page.waitForTimeout(500)
    check('logbook: title = escalator logbook title', (await page.getByTestId('logbook-header').innerText()).toLowerCase().includes(LB.page.title_escalator.toLowerCase()))
    check('logbook: label "Esk 1" + "Unit ID #13"', (await page.getByTestId('logbook-title').innerText()).includes('Esk 1') && (await page.getByTestId('logbook-header').innerText()).includes(LB.meta.elevatorId_escalator.replace('{{id}}', '13')))
    const header = await page.getByTestId('logbook-header').innerText()
    check('logbook header: no elevator wording, no control / door / lock fields', !word.test(header) && !/Simplex|Automatska|Wittur/.test(header), header.replace(/\n/g, ' | '))
    check('logbook: type badge escalator', (await page.getByTestId('logbook-header').getByTestId('unit-type-badge').getAttribute('data-unit-type')) === 'escalator')
    const body = await page.locator('main').innerText()
    check('logbook page: no "dizalo/elevator" wording in the escalator logbook', !word.test(body.replace(/Esk 1/g, '')), body.match(new RegExp('.{0,40}' + word.source + '.{0,40}', 'i'))?.[0] || '')
    await noOverflow(page, 'escalator logbook')
    await shot(page, '5-logbook')
    await ctx.close()
  }

  // ================= elevator-only location: the old wording, no badges
  mock.resetEscalators()
  {
    const { ctx, page } = await open('admin', '/dashboard/locations/1#elevators')
    await page.getByTestId('location-header').waitFor({ timeout: 15000 })
    await page.waitForTimeout(400)
    check('elevator-only location: tab "Elevators", no type badges', (await page.getByRole('tab').nth(1).innerText()).startsWith(L.tabs.elevators) && (await page.getByTestId('unit-type-badge').count()) === 0)
    check('elevator-only location: 2 cards, both buttons still offered', (await page.locator('[data-testid=elevator-card]').count()) === 2 && (await page.getByTestId('add-escalator').count()) === 1)
    await noOverflow(page, 'elevator-only')
    await shot(page, '6-elevator-only')
    await ctx.close()
  }
  // ================= viewer: read only
  mock.addEscalator()
  {
    const { ctx, page } = await open('viewer', '/dashboard/locations/1#elevators')
    await page.getByTestId('location-header').waitFor({ timeout: 15000 })
    await page.waitForTimeout(400)
    check('viewer: sees the escalator with its badge, no add buttons', (await card(page, 'Esk 1').count()) === 1 && (await page.getByTestId('add-elevator').count()) === 0 && (await page.getByTestId('add-escalator').count()) === 0)
    await ctx.close()
  }
  mock.resetEscalators()

  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})()
