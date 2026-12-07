/* LOCATION TYPE + POSTAL ADDRESS UI TEST - Playwright + mocked API (mock.cjs).
 *   cd frontend && npx vite --port 5731 --strictPort &
 *   BASE=http://localhost:5731 NODE_PATH=$(npm root -g) node scripts/mobile-check/location-type-check.cjs <outDir outside repo>   (exit 1 on failure)
 * Widths 375 and 1280, languages en and hr, admin: location list (type badge, address block "street / postal code city", legacy row without the new
 * fields = residential, no empty line), create dialog (type selector, postal code, city; payload incl. defaults), location profile header + Info tab,
 * edit dialog (prefilled, payload), no horizontal overflow, technician sees the type but has no create / edit. Screenshots into <outDir>. */
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const outDir = process.argv[2] || '/tmp/location-type-check'
const BASE = process.env.BASE || 'http://localhost:5731'
fs.mkdirSync(outDir, { recursive: true })
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)

;(async () => {
  const browser = await chromium.launch()
  for (const lang of ['en', 'hr']) {
    const L = require(`../../src/locales/${lang}/locations.json`)
    const T = L.locationType
    for (const width of [375, 1280]) {
      for (const role of ['admin', 'technician']) {
        const tag = `${lang}_${width}_${role}`
        mock.setAuthed(true)
        mock.setLanguage(lang)
        mock.locationPosts.length = 0
        mock.locationPuts.length = 0
        const ctx = await browser.newContext({ viewport: { width, height: 812 }, deviceScaleFactor: 1, isMobile: width < 1024, hasTouch: width < 1024 })
        await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
        await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
          const style = document.createElement('style'); style.textContent = '.tsqd-parent-container{display:none!important}'; document.head.appendChild(style)
        }))
        await ctx.route('**/api/**', (route) => mock.handle(route, role))
        const page = await ctx.newPage()
        page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
        const shot = (n) => page.screenshot({ path: path.join(outDir, `${tag}_${n}.png`), fullPage: true })

        // ---------- list
        await page.goto(`${BASE}/dashboard/locations`)
        await page.getByText(T[width ? 'residential' : 'residential']).first().waitFor({ timeout: 15000 })
        await page.waitForTimeout(500)
        const badges = await page.locator('[data-testid=location-type-badge]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-type'), e.textContent]))
        check(`${tag}: list shows a type badge per row (residential, company, legacy row = residential)`, badges.length >= 3 && badges[0][0] === 'residential' && badges[1][0] === 'company' && badges[2][0] === 'residential'
          && badges[0][1] === T.residential && badges[1][1] === T.company, JSON.stringify(badges))
        const addr = await page.locator('[data-testid=location-address]').evaluateAll((els) => els.map((e) => e.innerText.split('\n').map((s) => s.trim()).filter(Boolean)))
        check(`${tag}: address block = street + "<postal code> <city>" (two lines) when both exist`, addr.some((a) => a.length === 2 && a[1] === '10000 Zagreb'), JSON.stringify(addr))
        check(`${tag}: a legacy row (no postal code / city) shows the address only (no empty line, no "null")`, addr.some((a) => a.length === 1) && !(await page.locator('body').innerText()).match(/\bnull\b|undefined/), JSON.stringify(addr))
        check(`${tag}: no horizontal overflow (list)`, !(await overflow(page)))
        await shot('1-list')

        // ---------- create dialog (admin only)
        const newBtn = page.getByRole('button', { name: L.locations.newLocation, exact: false })
        if (role !== 'admin') {
          check(`${tag}: technician has no "new location" button`, (await newBtn.count()) === 0)
        } else {
          await newBtn.first().click()
          const typeSel = page.getByTestId('location-type-select')
          await typeSel.waitFor({ timeout: 5000 })
          check(`${tag}: create dialog: type selector defaults to residential, options "${T.residential}" / "${T.company}"`, (await typeSel.inputValue()) === 'residential'
            && (await typeSel.locator('option').allInnerTexts()).join('|') === `${T.residential}|${T.company}`)
          check(`${tag}: postal code + city fields present and empty`, (await page.getByTestId('location-postal-code').inputValue()) === '' && (await page.getByTestId('location-city').inputValue()) === '')
          check(`${tag}: no horizontal overflow (dialog)`, !(await overflow(page)))
          await shot('2-create')
          const textInputs = page.locator('[role=dialog] input:not([type=checkbox])')
          await typeSel.selectOption('company')
          await page.getByRole('dialog').locator('input').nth(0).fill('Ventex d.o.o.') // name
          await page.getByRole('dialog').locator('input').nth(1).fill('Ulica Primjera 123') // address
          await page.getByTestId('location-postal-code').fill(' 51000 ')
          await page.getByTestId('location-city').fill('Rijeka')
          await page.getByRole('dialog').getByRole('button', { name: lang === 'en' ? 'Save' : 'Spremi' }).click()
          await page.waitForTimeout(700)
          const post = mock.locationPosts[mock.locationPosts.length - 1]
          check(`${tag}: POST carries location_type company, postal code and city (trimmed)`, post && post.location_type === 'company' && post.postal_code === '51000' && post.city === 'Rijeka' && post.name === 'Ventex d.o.o.' && post.address === 'Ulica Primjera 123', JSON.stringify(post))
          void textInputs
          // default payload: residential, postal code / city null (never "")
          await page.goto(`${BASE}/dashboard/locations`)
          await newBtn.first().click()
          await page.getByTestId('location-type-select').waitFor()
          await page.getByRole('dialog').locator('input').nth(0).fill('Nike Katunara 4')
          await page.getByRole('dialog').locator('input').nth(1).fill('Nike Katunara 4')
          await page.getByRole('dialog').getByRole('button', { name: lang === 'en' ? 'Save' : 'Spremi' }).click()
          await page.waitForTimeout(700)
          const post2 = mock.locationPosts[mock.locationPosts.length - 1]
          check(`${tag}: untouched type / postal code / city -> residential, null, null`, post2 && post2.location_type === 'residential' && post2.postal_code === null && post2.city === null, JSON.stringify(post2))
        }

        // ---------- profile: header + Info tab + edit dialog
        await page.goto(`${BASE}/dashboard/locations/2`)
        await page.getByTestId('location-header').waitFor({ timeout: 15000 })
        await page.waitForTimeout(400)
        const header = await page.getByTestId('location-header').innerText()
        check(`${tag}: profile header shows the type badge and "10000 Zagreb" under the street address`, (await page.getByTestId('location-header').getByTestId('location-type-badge').innerText()) === T.company
          && /10000 Zagreb/.test(await page.getByTestId('location-header-address').innerText()) && !/\bnull\b|undefined/.test(header), header)
        check(`${tag}: no horizontal overflow (profile)`, !(await overflow(page)))
        await shot('3-profile')
        await page.goto(`${BASE}/dashboard/locations/2#info`)
        await page.getByTestId('location-panel-info').waitFor({ timeout: 10000 })
        const info = await page.getByTestId('location-panel-info').innerText()
        check(`${tag}: Info tab lists type, postal code and city`, info.includes(T.label) && info.includes(T.company) && info.includes(T.postalCode) && info.includes('10000') && info.includes(T.city) && info.includes('Zagreb'), info.slice(0, 300))
        await shot('4-info')
        if (role !== 'admin') {
          check(`${tag}: technician has no edit button`, (await page.getByTestId('edit-location').count()) === 0)
        } else {
          await page.getByTestId('edit-location').click()
          const typeSel = page.getByTestId('location-type-select')
          await typeSel.waitFor({ timeout: 5000 })
          check(`${tag}: edit dialog prefilled (company, 10000, Zagreb)`, (await typeSel.inputValue()) === 'company' && (await page.getByTestId('location-postal-code').inputValue()) === '10000' && (await page.getByTestId('location-city').inputValue()) === 'Zagreb')
          check(`${tag}: no horizontal overflow (edit dialog)`, !(await overflow(page)))
          await shot('5-edit')
          await typeSel.selectOption('residential')
          await page.getByTestId('location-postal-code').fill('')
          await page.getByTestId('location-city').fill('Opatija')
          await page.getByRole('dialog').getByRole('button', { name: lang === 'en' ? 'Save' : 'Spremi' }).click()
          await page.waitForTimeout(700)
          const put = mock.locationPuts[mock.locationPuts.length - 1]
          check(`${tag}: PUT carries residential, postal code null (cleared), city Opatija`, put && put.id === 2 && put.body.location_type === 'residential' && put.body.postal_code === null && put.body.city === 'Opatija', JSON.stringify(put))
        }
        // legacy location 3
        await page.goto(`${BASE}/dashboard/locations/3`)
        await page.getByTestId('location-header').waitFor({ timeout: 15000 })
        check(`${tag}: legacy location (no new fields): residential badge, street only`, (await page.getByTestId('location-header').getByTestId('location-type-badge').getAttribute('data-type')) === 'residential'
          && (await page.getByTestId('location-header-address').innerText()).trim() === 'Ulica kralja Zvonimira 12, 51000 Rijeka')
        await ctx.close()
      }
    }
  }
  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})()
