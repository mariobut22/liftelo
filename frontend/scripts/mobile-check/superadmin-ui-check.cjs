/* SUPERADMIN UI CHECK (Playwright, API mocked - mock.cjs). Needs:  cd frontend && npx vite --port 5503 &
 * Usage:  BASE=http://localhost:5503 NODE_PATH=$(npm root -g) node scripts/mobile-check/superadmin-ui-check.cjs <outDir outside the repo> [--shots]
 * For en/hr x 375/1280 px x light/dark it opens the superadmin dashboard (all tabs), the company detail page and EVERY superadmin dialog
 * (create company + all 13 company/member action dialogs) and asserts: dialog has a visible close X (>= 40 px, inside the top-right corner,
 * aria-label from common:actions.close) that closes it; Escape and outside click close it (en only); no horizontal overflow of page or dialog;
 * dialog stays inside the viewport; dialog surface is dark in dark mode / light in light mode; no raw i18n keys; 6 KPI cards; sticky tab bar;
 * touch targets >= 44 px on 375 px. Exit 1 on any FAIL. --shots saves a screenshot per state. */
const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')
const mock = require('./mock.cjs')

const BASE = process.env.BASE || 'http://localhost:5503'
const out = process.argv[2]
const SHOTS = process.argv.includes('--shots')
if (!out) { console.error('usage: superadmin-ui-check.cjs <outDir> [--shots]'); process.exit(2) }
fs.mkdirSync(out, { recursive: true })
let failures = 0
const check = (name, ok, extra = '') => { if (!ok) failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }

// company id -> [label of the button that opens the dialog, expected dialog kind]
const COMPANY_DIALOGS = [
  { company: 1, open: { testidless: 'plan' }, name: 'plan' },
  { company: 1, name: 'trial' },
  { company: 1, name: 'grant' },
  { company: 1, name: 'limits' },
  { company: 1, name: 'suspend' },
  { company: 1, name: 'cancel' },
  { company: 1, name: 'requestClosure' },
  { company: 9, name: 'unsuspend' },
  { company: 5, name: 'cancelClosure' },
  { company: 1, name: 'userRole' },
  { company: 1, name: 'userDisable' },
  { company: 1, name: 'userEnable' },
  { company: 1, name: 'userRemove' },
]

;(async () => {
  const browser = await chromium.launch()
  const labels = {}
  for (const lang of ['en', 'hr']) {
    for (const theme of ['light', 'dark']) {
      for (const width of [375, 1280]) {
        const tag = `${lang} ${width}px ${theme}`
        const full = lang === 'en' && theme === 'light' // Esc + outside click only here (same component everywhere)
        mock.setAuthed(true)
        mock.setLanguage(lang)
        const ctx = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: width < 600 })
        await ctx.addInitScript(([l, th]) => { localStorage.setItem('liftelo_language', l); localStorage.setItem('liftelo-theme', th) }, [lang, theme])
        const page = await ctx.newPage()
        await page.route('**/api/**', (route) => mock.handle(route, 'superadmin'))
        const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(out, `${name}-${lang}-${width}-${theme}.png`), fullPage: false }) }
        const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
        const noRawKeys = async (what) => {
          const text = await page.evaluate(() => document.body.innerText)
          check(`${tag} ${what}: no raw i18n keys`, !/\b(superadmin|common):[a-zA-Z]|superadminDashboard\.|companyDetail\.|monitoring\./.test(text))
        }

        // ---------- dashboard (companies tab)
        await page.goto(`${BASE}/superadmin`)
        await page.waitForSelector('[data-testid="superadmin-kpi"]')
        await page.waitForSelector('[data-testid="status-chips"]')
        await page.waitForTimeout(400)
        check(`${tag} dashboard: 6 KPI cards`, (await page.locator('[data-testid="superadmin-kpi"]').count()) === 6)
        check(`${tag} dashboard: no horizontal overflow`, (await overflow()) <= 0, `overflow ${await overflow()}px`)
        await noRawKeys('dashboard')
        const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
        check(`${tag} dashboard: theme applied`, isDark === (theme === 'dark'))
        await shot('dashboard')
        // status chip filter works
        const chips = page.locator('[data-testid="status-chips"] button[aria-pressed]')
        check(`${tag} dashboard: status chips present`, (await chips.count()) >= 3)
        await chips.nth(1).click()
        const shown = await page.locator('main li, ul.space-y-3 > li, tbody tr').count()
        check(`${tag} dashboard: status chip filters list`, shown > 0 && shown < 9)
        await chips.nth(0).click()
        // search + clear X
        await page.getByRole('textbox').first().fill('zzzz')
        check(`${tag} dashboard: search shows empty state + clear X`, (await page.locator('[data-testid="empty-state"]').count()) === 1 && (await page.locator('button[aria-label]').filter({ has: page.locator('svg') }).count()) > 0)
        await page.getByRole('textbox').first().fill('')
        // sticky tab bar
        await page.evaluate(() => window.scrollTo(0, 400))
        await page.waitForTimeout(150)
        const tabTop = await page.locator('[data-testid="superadmin-tabbar"]').evaluate((el) => Math.round(el.getBoundingClientRect().top))
        check(`${tag} dashboard: tab bar is sticky`, tabTop <= 1, `top ${tabTop}`)
        await page.evaluate(() => window.scrollTo(0, 0))
        if (width < 600) {
          const small = await page.evaluate(() => [...document.querySelectorAll('button, a[role="tab"], [role="tab"], select, input')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 43.5 && !el.closest('[data-state]') && !/tanstack/i.test(el.getAttribute('aria-label') || el.textContent || '') }).map((el) => `${el.tagName}:${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 20)}:${Math.round(el.getBoundingClientRect().height)}`))
          check(`${tag} dashboard: touch targets >= 44 px`, small.length === 0, small.slice(0, 5).join(' | '))
        }

        // other tabs
        for (const tab of ['revenue', 'health', 'audit', 'growth']) {
          await page.goto(`${BASE}/superadmin?tab=${tab}`)
          await page.waitForTimeout(900)
          check(`${tag} tab ${tab}: no horizontal overflow`, (await overflow()) <= 0, `overflow ${await overflow()}px`)
          await noRawKeys(`tab ${tab}`)
          if (tab === 'revenue') await shot('revenue')
        }

        // ---------- create company dialog
        const checkDialog = async (name, closeVia) => {
          const dialog = page.getByRole('dialog')
          await dialog.waitFor({ state: 'visible', timeout: 4000 })
          await page.waitForTimeout(250)
          const info = await page.evaluate(() => {
            const d = document.querySelector('[role="dialog"]')
            const r = d.getBoundingClientRect()
            const x = d.querySelector('[data-testid="dialog-close"]')
            const xr = x ? x.getBoundingClientRect() : null
            const bg = getComputedStyle(d).backgroundColor.match(/[\d.]+/g).map(Number)
            const lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255
            const clipped = [...d.querySelectorAll('*')].some((el) => { const er = el.getBoundingClientRect(); return er.width > 0 && er.right > r.right + 1 && !el.closest('[data-testid="dialog-close"]') && !el.closest('.overflow-x-auto') && er.left < r.right })
            return {
              hasX: Boolean(x), aria: x && x.getAttribute('aria-label'), xw: xr && xr.width, xh: xr && xr.height,
              xInCorner: xr && xr.right <= r.right + 0.5 && xr.top >= r.top - 0.5 && xr.top - r.top < 24 && r.right - xr.right < 24,
              inView: r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= -0.5 && r.bottom <= window.innerHeight + 0.5,
              lum, docOverflow: document.documentElement.scrollWidth - window.innerWidth, dialogOverflow: d.scrollWidth - d.clientWidth, clipped,
              hasScrollWrapper: Boolean(d.querySelector('[data-testid="superadmin-dialog-scroll"]')),
            }
          })
          check(`${tag} dialog ${name}: close X visible (>= 40 px) in top-right corner`, info.hasX && info.xw >= 40 && info.xh >= 40 && info.xInCorner, JSON.stringify({ w: info.xw, h: info.xh, c: info.xInCorner }))
          check(`${tag} dialog ${name}: X has aria-label`, Boolean(info.aria) && info.aria.length > 1 && !/actions\.close/.test(info.aria), String(info.aria))
          check(`${tag} dialog ${name}: inside viewport, no horizontal overflow`, info.inView && info.docOverflow <= 0 && info.dialogOverflow <= 0 && !info.clipped, JSON.stringify({ inView: info.inView, doc: info.docOverflow, dlg: info.dialogOverflow, clipped: info.clipped }))
          check(`${tag} dialog ${name}: surface matches ${theme} theme`, theme === 'dark' ? info.lum < 0.25 : info.lum > 0.85, `lum ${info.lum.toFixed(2)}`)
          const text = await dialog.innerText()
          check(`${tag} dialog ${name}: no raw i18n keys`, !/companyDetail\.|createCompanyModal\.|superadminDashboard\./.test(text))
          if (name === 'userDisable' || name === 'plan' || name === 'create') await shot(`dialog-${name}`)
          // close via X (and Esc / outside click on the "full" run)
          await page.locator('[data-testid="dialog-close"]').click()
          await dialog.waitFor({ state: 'hidden', timeout: 3000 }).then(() => check(`${tag} dialog ${name}: X closes it`, true)).catch(() => check(`${tag} dialog ${name}: X closes it`, false))
        }
        const reopenAndCheckOther = async (openFn, name) => {
          await openFn()
          const dialog = page.getByRole('dialog')
          await dialog.waitFor({ state: 'visible' })
          await page.keyboard.press('Escape')
          await dialog.waitFor({ state: 'hidden', timeout: 3000 }).then(() => check(`${tag} dialog ${name}: Escape closes it`, true)).catch(() => check(`${tag} dialog ${name}: Escape closes it`, false))
          await openFn()
          await dialog.waitFor({ state: 'visible' })
          await page.mouse.click(3, 3)
          await dialog.waitFor({ state: 'hidden', timeout: 3000 }).then(() => check(`${tag} dialog ${name}: outside click closes it`, true)).catch(() => check(`${tag} dialog ${name}: outside click closes it`, false))
        }

        await page.goto(`${BASE}/superadmin`)
        await page.waitForSelector('[data-testid="superadmin-kpi"]')
        const openCreate = async () => { await page.locator('button:has(svg.lucide-plus)').first().click() }
        await openCreate()
        await checkDialog('create', 'x')
        if (full) await reopenAndCheckOther(openCreate, 'create')

        // ---------- company detail + all action dialogs
        let currentCompany = null
        const gotoCompany = async (id) => {
          if (currentCompany === id) return
          await page.goto(`${BASE}/superadmin/companies/${id}`)
          await page.waitForSelector('h1')
          await page.waitForTimeout(500)
          currentCompany = id
        }
        await gotoCompany(1)
        check(`${tag} company 1: no horizontal overflow`, (await overflow()) <= 0, `overflow ${await overflow()}px`)
        await noRawKeys('company')
        await shot('company')
        for (const tab of ['skeleton']) void tab

        // find the buttons by their translated label from the i18n json files
        const enHr = JSON.parse(fs.readFileSync(path.join(__dirname, `../../src/locales/${lang}/superadmin.json`), 'utf8'))
        const cd = enHr.companyDetail
        const BUTTON_LABEL = {
          plan: cd.subscription.changePlan, trial: cd.subscription.extendTrial, grant: cd.subscription.grantFree, limits: cd.limits.edit,
          suspend: cd.subscription.suspend, unsuspend: cd.subscription.unsuspend, cancel: cd.subscription.cancel, requestClosure: cd.closure.request,
          cancelClosure: cd.closure.cancel, userRole: cd.members.changeRole, userDisable: cd.members.disable, userEnable: cd.members.enable, userRemove: cd.members.remove,
        }
        void labels
        for (const item of COMPANY_DIALOGS) {
          await gotoCompany(item.company)
          const label = BUTTON_LABEL[item.name]
          const isMember = item.name.startsWith('user')
          // member actions: the mobile list and the desktop table both render buttons; use the visible one
          const openFn = async () => {
            await page.locator('button:visible', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first().click()
          }
          if (isMember && item.name === 'userEnable') {
            // userEnable is on the disabled member (id 3) - same page
          }
          try {
            await openFn()
          } catch (err) {
            check(`${tag} dialog ${item.name}: opens`, false, String(err.message).split('\n')[0])
            continue
          }
          await checkDialog(item.name, 'x')
          if (full && ['plan', 'userRemove', 'cancelClosure'].includes(item.name)) await reopenAndCheckOther(openFn, item.name)
        }
        check(`${tag} company: still no horizontal overflow after dialogs`, (await overflow()) <= 0)
        await ctx.close()
      }
    }
  }
  await browser.close()
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED')
  process.exit(failures ? 1 : 0)
})()
