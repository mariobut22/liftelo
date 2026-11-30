/* ELEVATOR LIMIT PER PLAN TEST. Playwright + mocked API (mock.cjs: setElevatorUsage, import scenario "limit.csv", 409 elevator_limit_reached).
 *   cd frontend && npx vite --port 5729 --strictPort &
 *   BASE=http://localhost:5729 NODE_PATH=$(npm root -g) node scripts/mobile-check/elevator-limits-check.cjs <outDir outside repo>   (exit 1 on failure)
 * Roles admin / technician / viewer, widths 375 and 1280, languages en and hr.
 * Admin: Settings > Billing shows "Elevators 37 / 50" + progress bar (green < 80%, amber from 80%, red at 100%, over-limit note, unlimited has no bar),
 * plan cards say "up to 50 / 200 / unlimited elevators"; add-elevator dialog at the limit shows the friendly message + Upgrade button (no form, no
 * submit); a server 409 elevator_limit_reached (stale usage) flips the dialog to the message; the import preview names the rows that do not fit
 * and blocks Continue, with the Upgrade button; below the limit nothing is shown. Technician/viewer: no add-elevator button, no billing page.
 * No horizontal overflow; Locations/QR untouched. */
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const outDir = process.argv[2] || '/tmp/elevator-limits-check'
const BASE = process.env.BASE || 'http://localhost:5729'
fs.mkdirSync(outDir, { recursive: true })
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const fill = (text, vars = {}) => text.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k]))
const T = (id) => `[data-testid=${id}]`

;(async () => {
  const browser = await chromium.launch()
  for (const lang of ['en', 'hr']) {
    const C = require(`../../src/locales/${lang}/common.json`)
    const S = require(`../../src/locales/${lang}/settings.json`)
    const I = require(`../../src/locales/${lang}/import.json`)
    for (const width of [375, 1280]) {
      for (const role of ['admin', 'technician', 'viewer']) {
        const tag = `${lang}_${width}_${role}`
        mock.setAuthed(true)
        mock.setLanguage(lang)
        mock.setElevatorUsage(37, 50)
        const ctx = await browser.newContext({ viewport: { width, height: 812 }, deviceScaleFactor: 1, isMobile: width < 1024, hasTouch: width < 1024 })
        await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
        await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
          const style = document.createElement('style'); style.textContent = '.tsqd-parent-container{display:none!important}'; document.head.appendChild(style)
        }))
        await ctx.route('**/api/**', (route) => mock.handle(route, role))
        const page = await ctx.newPage()
        page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
        const shot = (n) => page.screenshot({ path: path.join(outDir, `${tag}_${n}.png`), fullPage: true })
        const noOverflow = async (what) => check(`${tag}: no horizontal overflow (${what})`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1)

        if (role !== 'admin') {
          await page.goto(`${BASE}/dashboard/locations/1#elevators`)
          await page.getByTestId('location-header').waitFor({ timeout: 15000 })
          await page.waitForTimeout(400)
          check(`${tag}: no add-elevator button, no limit notice`, (await page.getByTestId('add-elevator').count()) === 0 && (await page.locator(T('elevator-limit-notice')).count()) === 0)
          await noOverflow('location elevators')
          await page.goto(`${BASE}/dashboard/import`)
          await page.waitForSelector(T('import-forbidden'), { timeout: 8000 })
          check(`${tag}: import is admin only (unchanged)`, true)
          await ctx.close()
          continue
        }

        // ---------- Settings > Billing usage card
        const usage = async (used, limit) => {
          mock.setElevatorUsage(used, limit)
          await page.goto(`${BASE}/dashboard/settings`, { waitUntil: 'networkidle' })
          await page.waitForSelector(T('elevator-usage'), { timeout: 10000 })
        }
        await usage(37, 50)
        check(`${tag}: usage reads "37 / 50"`, norm(await page.locator(T('elevator-usage-value')).innerText()) === '37 / 50')
        check(`${tag}: label translated (${S.billing.elevators})`, norm(await page.locator(T('elevator-usage')).innerText()).toLowerCase().includes(S.billing.elevators.toLowerCase()))
        check(`${tag}: 74% = green, no note`, (await page.locator(T('elevator-usage')).getAttribute('data-state')) === 'ok' && (await page.locator(T('elevator-usage-note')).count()) === 0
          && (await page.locator(T('elevator-usage-bar')).getAttribute('class')).includes('emerald'))
        check(`${tag}: progress bar width 74%`, (await page.locator(T('elevator-usage-bar')).getAttribute('style')).includes('74%'))
        // plan cards
        check(`${tag}: plan card starter "${fill(S.billing.planElevatorsUpTo, { count: 50 })}"`, norm(await page.locator(T('plan-elevators-starter')).innerText()) === fill(S.billing.planElevatorsUpTo, { count: 50 }))
        check(`${tag}: plan card pro up to 200`, norm(await page.locator(T('plan-elevators-pro')).innerText()) === fill(S.billing.planElevatorsUpTo, { count: 200 }))
        check(`${tag}: plan card corporate unlimited`, norm(await page.locator(T('plan-elevators-corporate')).innerText()) === S.billing.planElevatorsUnlimited)
        await noOverflow('settings 37/50')
        await shot('1-usage-ok')

        await usage(41, 50)
        check(`${tag}: 82% = amber warning with note`, (await page.locator(T('elevator-usage')).getAttribute('data-state')) === 'near'
          && (await page.locator(T('elevator-usage-bar')).getAttribute('class')).includes('amber') && norm(await page.locator(T('elevator-usage-note')).innerText()) === S.billing.elevatorsNear)
        await shot('2-usage-near')
        await usage(50, 50)
        check(`${tag}: 100% = red, "limit reached" note`, (await page.locator(T('elevator-usage')).getAttribute('data-state')) === 'full'
          && (await page.locator(T('elevator-usage-bar')).getAttribute('class')).includes('rose') && norm(await page.locator(T('elevator-usage-note')).innerText()) === S.billing.elevatorsFull)
        await shot('3-usage-full')
        await usage(60, 50)
        check(`${tag}: grandfathered 60 / 50: bar capped, explanation`, norm(await page.locator(T('elevator-usage-value')).innerText()) === '60 / 50'
          && (await page.locator(T('elevator-usage-bar')).getAttribute('style')).includes('100%') && norm(await page.locator(T('elevator-usage-note')).innerText()) === S.billing.elevatorsOver)
        await usage(300, null)
        check(`${tag}: unlimited shows only the count, no bar`, norm(await page.locator(T('elevator-usage-value')).innerText()) === fill(S.billing.elevatorsUnlimited, { used: 300 }) && (await page.locator(T('elevator-usage-bar')).count()) === 0)
        await noOverflow('settings unlimited')

        // ---------- add elevator
        const gotoLocation = async () => {
          await page.goto(`${BASE}/dashboard/locations/1#elevators`)
          await page.reload() // a real reload: the same URL would keep the cached billing query
          await page.getByTestId('location-header').waitFor({ timeout: 15000 })
          await page.waitForTimeout(500)
        }
        mock.setElevatorUsage(37, 50)
        await gotoLocation()
        await page.getByTestId('add-elevator').click()
        await page.getByRole('dialog').waitFor({ timeout: 5000 })
        check(`${tag}: below the limit the add form is shown, no notice`, (await page.locator(T('elevator-limit-notice')).count()) === 0 && (await page.getByRole('dialog').locator('input').count()) >= 3)
        await page.keyboard.press('Escape')
        await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})

        mock.setElevatorUsage(50, 50)
        await gotoLocation()
        await page.getByTestId('add-elevator').click()
        await page.getByRole('dialog').waitFor({ timeout: 5000 })
        const notice = page.locator(T('elevator-limit-notice'))
        await notice.waitFor({ timeout: 5000 })
        const noticeText = norm(await notice.innerText())
        check(`${tag}: at the limit: friendly message with 50/50 numbers`, noticeText.includes(C.elevatorLimit.title) && noticeText.includes(norm(fill(C.elevatorLimit.body, { limit: 50, used: 50 }))), noticeText)
        check(`${tag}: Upgrade plan button (admin) links to billing`, norm(await page.locator(T('elevator-limit-upgrade')).innerText()) === C.elevatorLimit.upgrade
          && (await page.locator(T('elevator-limit-upgrade')).getAttribute('href')) === '/dashboard/settings#billing')
        check(`${tag}: no form fields and the save button is disabled`, (await page.getByRole('dialog').locator('input').count()) === 0 && await page.getByRole('dialog').locator('button[type=submit]').isDisabled())
        check(`${tag}: no raw error code or backend text`, !noticeText.includes('elevator_limit_reached'))
        await noOverflow('add dialog at limit')
        await shot('4-add-blocked')
        await page.keyboard.press('Escape')
        await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})

        // stale usage: UI thinks there is room, the server refuses (409) -> dialog switches to the message
        mock.setElevatorUsage(37, 50)
        await gotoLocation()
        await page.getByTestId('add-elevator').click()
        await page.getByRole('dialog').waitFor({ timeout: 5000 })
        await page.getByRole('dialog').locator('input').first().fill('Lift Z')
        mock.setElevatorUsage(50, 50) // someone else filled the plan meanwhile
        await page.getByRole('dialog').locator('button[type=submit]').click()
        await page.locator(T('elevator-limit-notice')).waitFor({ timeout: 8000 })
        check(`${tag}: server 409 elevator_limit_reached -> dialog shows the upgrade message`, (await page.locator(T('elevator-limit-notice')).count()) === 1)
        await page.keyboard.press('Escape')

        // ---------- import wizard
        mock.setElevatorUsage(47, 50)
        await page.goto(`${BASE}/dashboard/import`, { waitUntil: 'networkidle' })
        await page.reload({ waitUntil: 'networkidle' })
        await page.waitForSelector(T('import-page'), { timeout: 8000 })
        const csvRows = 'Naziv;Adresa;Dizalo\r\nA;B;D1\r\n'
        await page.locator(T('import-file-input')).setInputFiles({ name: 'limit.csv', mimeType: 'text/csv', buffer: Buffer.from(csvRows) })
        await page.waitForSelector(T('import-step-check'), { timeout: 8000 })
        const imp = page.locator(T('elevator-limit-notice'))
        await imp.waitFor({ timeout: 5000 })
        const impText = norm(await imp.innerText())
        check(`${tag}: import preview says how many elevators do not fit`, impText.includes(norm(fill(C.elevatorLimit.importBody, { requested: 6, remaining: 3, used: 47, limit: 50, over: 3 }))), impText)
        check(`${tag}: Continue is blocked`, await page.locator(T('import-continue')).isDisabled())
        const rowsFlagged = await page.locator('tbody tr').filter({ hasText: fill(I.rowMessages.elevator_limit_exceeded, { limit: 50 }) }).count()
        check(`${tag}: 3 rows carry the translated "does not fit" message`, rowsFlagged === 3, String(rowsFlagged))
        check(`${tag}: Upgrade plan button in the import flow`, (await page.locator(T('elevator-limit-upgrade')).count()) === 1)
        await noOverflow('import preview over limit')
        await shot('5-import-over')
        // a file that fits: no notice
        await page.locator(T('import-choose-other')).click()
        await page.locator(T('import-file-input')).setInputFiles({ name: 'ok.csv', mimeType: 'text/csv', buffer: Buffer.from(csvRows) })
        await page.waitForSelector(T('import-step-check'), { timeout: 8000 })
        check(`${tag}: a file that fits shows no limit notice and can continue`, (await page.locator(T('elevator-limit-notice')).count()) === 0 && await page.locator(T('import-continue')).isEnabled())
        await ctx.close()
      }
    }
  }
  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
