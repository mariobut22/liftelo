/* COMPANY USER MANAGEMENT UI TEST (Playwright + mocked API: mock.cjs).
 *   cd frontend && npx vite --port 5622 --strictPort &
 *   BASE=http://localhost:5622 NODE_PATH=$(npm root -g) node scripts/mobile-check/users-admin-check.cjs <outDir outside repo>
 * (exit 1 on failure). Admin vs technician vs viewer, widths 375 and 1280, languages en and hr, light and dark.
 * Covers: technician/viewer see nothing (redirect, no users nav entry, no API content); admin list = cards on mobile / table on desktop,
 * name + e-mail, role badge, status (active / disabled / invited / erased), "Online" green dot + last seen + last login, monthly stats line,
 * row menu items per rule (self / disabled / erased), edit (name, role; own role locked), disable confirm, enable, remove (+ erase option),
 * reset password (link shown to copy when e-mail is not configured, "e-mailed" when it is), last-admin badge, user detail page,
 * public /reset-password page, no horizontal overflow. */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/users-admin-check'] = process.argv.slice(2)
const BASE = process.env.BASE || 'http://localhost:5622'
fs.mkdirSync(outDir, { recursive: true })
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }


// relative luminance 0..1 of any CSS colour string (computed styles may be oklch() / color(); a 1px canvas converts them to sRGB)
const LUM = `(c) => { const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true }); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255 }`

const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)

async function newPage(browser, { lang, width, scenario, dark = false }) {
  mock.setAuthed(true)
  mock.setLanguage(lang)
  mock.resetCompanyUsers()
  const ctx = await browser.newContext({
    viewport: { width, height: 900 }, deviceScaleFactor: 2, isMobile: width < 1024, hasTouch: width < 1024,
    userAgent: width < 1024 ? devices['iPhone 13'].userAgent : undefined,
    colorScheme: dark ? 'dark' : 'light',
  })
  await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
  if (dark) await ctx.addInitScript(() => localStorage.setItem('liftelo-theme', 'dark'))
  await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style')
    style.textContent = '.tsqd-parent-container{display:none!important}'
    document.head.appendChild(style)
  }))
  await ctx.route('**/api/**', (route) => mock.handle(route, scenario))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
  return { ctx, page }
}

;(async () => {
  const browser = await chromium.launch()
  for (const lang of ['en', 'hr']) {
    const U = require(`../../src/locales/${lang}/users.json`)
    const A = require(`../../src/locales/${lang}/auth.json`)
    const C = require(`../../src/locales/${lang}/common.json`)
    for (const width of [375, 1280]) {
      const mobile = width < 1024
      const row = (id) => (mobile ? `member-card-${id}` : `member-row-${id}`)

      // ---- technician / viewer: nothing of this ----
      for (const scenario of ['technician', 'viewer']) {
        const tag = `${lang}-${width}-${scenario}`
        const { ctx, page } = await newPage(browser, { lang, width, scenario })
        await page.goto(`${BASE}/dashboard/users`, { waitUntil: 'networkidle' })
        check(`[${tag}] /dashboard/users redirects away`, !page.url().includes('/dashboard/users'), page.url())
        check(`[${tag}] no users card`, (await page.getByTestId('company-users-card').count()) === 0)
        await page.goto(`${BASE}/dashboard/users/2`, { waitUntil: 'networkidle' })
        check(`[${tag}] /dashboard/users/2 redirects away`, !page.url().includes('/dashboard/users'), page.url())
        check(`[${tag}] no member actions on the page`, (await page.getByTestId('member-actions').count()) === 0)
        await ctx.close()
      }

      // ---- admin ----
      const tag = `${lang}-${width}-admin`
      const { ctx, page } = await newPage(browser, { lang, width, scenario: 'admin' })
      await page.goto(`${BASE}/dashboard/users`, { waitUntil: 'networkidle' })
      await page.getByTestId('company-users-card').waitFor({ timeout: 15000 })
      await page.getByTestId(row(1)).waitFor({ timeout: 10000 })
      await page.screenshot({ path: path.join(outDir, `${tag}-list.png`), fullPage: true })
      check(`[${tag}] ${mobile ? 'cards' : 'table'} visible, ${mobile ? 'table' : 'cards'} hidden`,
        (await page.getByTestId(mobile ? 'members-cards' : 'members-table').isVisible()) && (await page.getByTestId(mobile ? 'members-table' : 'members-cards').count()) === 0)
      check(`[${tag}] no horizontal overflow`, !(await overflow(page)))
      const r1 = page.getByTestId(row(1))
      const r2 = page.getByTestId(row(2))
      const r3 = page.getByTestId(row(3))
      const r4 = page.getByTestId(row(4))
      const r5 = page.getByTestId(row(5))
      const r6 = page.getByTestId(row(6))
      const t1 = await r1.innerText(); const t2 = await r2.innerText(); const t3 = await r3.innerText(); const t4 = await r4.innerText(); const t5 = await r5.innerText(); const t6 = await r6.innerText()
      check(`[${tag}] name + e-mail`, t2.includes('Ivan Horvat') && t2.includes('ivan.horvat.s.jako.dugim.emailom@primjer-tvrtke.hr'))
      check(`[${tag}] role badges (${C.roles.admin} / ${C.roles.technician} / ${C.roles.viewer})`, t1.includes(C.roles.admin) && t2.includes(C.roles.technician) && t3.includes(C.roles.viewer))
      check(`[${tag}] status badges active / disabled`, t2.includes(U.members.status.active) && t4.includes(U.members.status.disabled))
      check(`[${tag}] "You" badge on self`, t1.includes(U.members.you))
      check(`[${tag}] "${U.members.online}" with green dot for the user seen 20 s ago`, (await page.getByTestId('member-online-1').count()) === 1 && t1.includes(U.members.online))
      check(`[${tag}] not online when seen 3 h ago / 7 min ago`, (await page.getByTestId('member-online-2').count()) === 0 && (await page.getByTestId('member-online-6').count()) === 0)
      check(`[${tag}] last seen relative time + last login`, /3|tri/i.test(t2) && t2.includes(U.members.lastLogin.split('{{')[0].trim()), t2.replace(/\n/g, ' | '))
      check(`[${tag}] never seen / no sign-in yet`, t3.includes(U.members.neverSeen) && t3.includes(U.members.neverLoggedIn))
      check(`[${tag}] erased user shows "Former user #5", no e-mail`, t5.includes(U.members.erasedUser.replace('{{id}}', '5')) && !t5.includes('@'))
      check(`[${tag}] invitation shown with status "${U.members.status.invited}"`, await page.getByTestId(`invitation-${mobile ? 'card' : 'row'}-1`).innerText().then((x) => x.includes('invited@primjer-tvrtke.hr') && x.includes(U.members.status.invited)))
      check(`[${tag}] two admins -> no "last admin" badge`, !t1.includes(U.members.lastAdminBadge) && !t6.includes(U.members.lastAdminBadge))

      // monthly stats line
      await page.getByTestId('member-stats-toggle-2').click()
      const stats = page.getByTestId('member-stats-2')
      await stats.waitFor({ timeout: 8000 })
      const st = await stats.innerText()
      check(`[${tag}] monthly stats expand (RMS 7, interventions 3, work orders 2)`, st.includes('7') && st.includes('3') && st.includes('2') && st.includes(U.members.stats.rms) && st.includes(U.members.stats.workOrders), st.replace(/\n/g, ' '))
      check(`[${tag}] stats: no overflow`, !(await overflow(page)))
      await page.getByTestId('member-stats-toggle-2').click()
      check(`[${tag}] stats collapse`, (await page.getByTestId('member-stats-2').count()) === 0)

      // row menus per rule
      const menuItems = async (id) => {
        await page.getByTestId(`member-menu-${id}`).click()
        const items = await page.getByRole('menuitem').allInnerTexts()
        await page.keyboard.press('Escape')
        return items.map((x) => x.trim())
      }
      const m2 = await menuItems(2)
      check(`[${tag}] menu (technician): Open, Edit, Disable, Reset password, Sign out, Remove`,
        [U.members.menu.open, U.members.menu.edit, U.members.menu.disable, U.members.menu.resetPassword, U.members.menu.signOut, U.members.menu.remove].every((x) => m2.includes(x)) && !m2.includes(U.members.menu.enable), JSON.stringify(m2))
      const m1 = await menuItems(1)
      check(`[${tag}] menu (self): Open + Edit only`, m1.includes(U.members.menu.open) && m1.includes(U.members.menu.edit) && !m1.includes(U.members.menu.disable) && !m1.includes(U.members.menu.remove) && !m1.includes(U.members.menu.resetPassword), JSON.stringify(m1))
      const m4 = await menuItems(4)
      check(`[${tag}] menu (disabled): Enable, no Disable / Reset`, m4.includes(U.members.menu.enable) && !m4.includes(U.members.menu.disable) && !m4.includes(U.members.menu.resetPassword), JSON.stringify(m4))
      check(`[${tag}] erased user has no menu`, (await page.getByTestId('member-menu-5').count()) === 0)

      // Edit
      mock.companyUsersCalls.length = 0
      await page.getByTestId('member-menu-2').click()
      await page.getByRole('menuitem', { name: U.members.menu.edit, exact: true }).click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 8000 })
      await dlg.locator('#member-edit-name').fill('Ivan Novi')
      await dlg.locator('#member-edit-role').selectOption('viewer')
      await page.screenshot({ path: path.join(outDir, `${tag}-edit.png`) })
      await dlg.getByTestId('member-edit-save').click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      const editCall = mock.companyUsersCalls.find((c) => c.method === 'PATCH' && c.id === 2)
      check(`[${tag}] edit sends name + role`, editCall && editCall.body.full_name === 'Ivan Novi' && editCall.body.role === 'viewer', JSON.stringify(editCall))
      await page.getByTestId(row(2)).filter({ hasText: 'Ivan Novi' }).waitFor({ timeout: 8000 })
      check(`[${tag}] list refreshed with the new name`, true)
      // own role is locked
      await page.getByTestId('member-menu-1').click()
      await page.getByRole('menuitem', { name: U.members.menu.edit, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      check(`[${tag}] own role select disabled + hint`, (await dlg.locator('#member-edit-role').isDisabled()) && (await dlg.innerText()).includes(U.members.edit.ownRoleHint))
      await page.keyboard.press('Escape')
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })

      // Disable
      mock.companyUsersCalls.length = 0
      await page.getByTestId('member-menu-6').click()
      await page.getByRole('menuitem', { name: U.members.menu.disable, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      check(`[${tag}] disable dialog explains sign-out`, (await dlg.innerText()).includes('Second Admin'))
      await page.screenshot({ path: path.join(outDir, `${tag}-disable.png`) })
      await dlg.getByTestId('member-disable-confirm').click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      check(`[${tag}] disable call`, mock.companyUsersCalls.some((c) => c.sub === 'disable' && c.id === 6))
      await page.getByTestId(row(6)).filter({ hasText: U.members.status.disabled }).waitFor({ timeout: 8000 })
      check(`[${tag}] status badge now "${U.members.status.disabled}"`, true)
      // Enable (no dialog)
      await page.getByTestId('member-menu-6').click()
      await page.getByRole('menuitem', { name: U.members.menu.enable, exact: true }).click()
      await page.getByTestId(row(6)).filter({ hasText: U.members.status.active }).waitFor({ timeout: 8000 })
      check(`[${tag}] enable works without a dialog`, mock.companyUsersCalls.some((c) => c.sub === 'enable' && c.id === 6))

      // Reset password: link to copy (e-mail not configured)
      await page.getByTestId('member-menu-3').click()
      await page.getByRole('menuitem', { name: U.members.menu.resetPassword, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      check(`[${tag}] reset dialog explains e-mail is not configured`, (await dlg.innerText()).includes(U.members.reset.emailOff.slice(0, 25)))
      await dlg.getByTestId('member-reset-send').click()
      const urlInput = dlg.getByTestId('member-reset-url')
      await urlInput.waitFor({ timeout: 8000 })
      const url = await urlInput.inputValue()
      check(`[${tag}] one-time link shown to copy`, /\/reset-password\?token=[0-9a-f]{64}$/.test(url), url)
      check(`[${tag}] copy button + hint with expiry`, (await dlg.getByTestId('member-reset-copy').count()) === 1 && (await dlg.innerText()).includes('60'))
      check(`[${tag}] dialog fits the screen`, !(await overflow(page)))
      await page.screenshot({ path: path.join(outDir, `${tag}-reset-link.png`) })
      await dlg.getByRole('button', { name: U.members.reset.close, exact: true }).click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })

      // Remove with erase
      mock.companyUsersCalls.length = 0
      await page.getByTestId('member-menu-3').click()
      await page.getByRole('menuitem', { name: U.members.menu.remove, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      check(`[${tag}] remove dialog explains history stays`, (await dlg.innerText()).includes(U.members.remove.effectHistory))
      await dlg.getByTestId('member-remove-anonymize').check()
      check(`[${tag}] erase option changes the confirm button`, (await dlg.getByTestId('member-remove-confirm').innerText()).includes(U.members.remove.confirmErase))
      await page.screenshot({ path: path.join(outDir, `${tag}-remove.png`) })
      await dlg.getByTestId('member-remove-confirm').click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      const rm = mock.companyUsersCalls.find((c) => c.sub === 'remove' && c.id === 3)
      check(`[${tag}] remove + anonymize call`, rm && rm.body.anonymize === true, JSON.stringify(rm))
      await page.getByTestId(row(3)).filter({ hasText: U.members.erasedUser.replace('{{id}}', '3') }).waitFor({ timeout: 8000 })
      check(`[${tag}] removed + erased user now shows as former user`, true)
      // plain remove
      mock.companyUsersCalls.length = 0
      await page.getByTestId('member-menu-4').click()
      await page.getByRole('menuitem', { name: U.members.menu.remove, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      await dlg.getByTestId('member-remove-confirm').click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      await page.getByTestId(row(4)).waitFor({ state: 'detached', timeout: 8000 })
      check(`[${tag}] plain remove (anonymize false) drops the row`, mock.companyUsersCalls.some((c) => c.sub === 'remove' && c.id === 4 && c.body.anonymize === false))

      // Reset: e-mail configured
      mock.setCompanyUsersEmail(true)
      await page.reload({ waitUntil: 'networkidle' })
      await page.getByTestId(row(2)).waitFor({ timeout: 10000 })
      await page.getByTestId('member-menu-2').click()
      await page.getByRole('menuitem', { name: U.members.menu.resetPassword, exact: true }).click()
      await dlg.waitFor({ timeout: 8000 })
      check(`[${tag}] e-mail configured: dialog says the link will be e-mailed`, (await dlg.innerText()).includes('ivan.horvat.s.jako.dugim.emailom@primjer-tvrtke.hr'))
      await dlg.getByTestId('member-reset-send').click()
      await dlg.getByTestId('member-reset-emailed').waitFor({ timeout: 8000 })
      check(`[${tag}] e-mailed: no link shown to the admin`, (await dlg.getByTestId('member-reset-url').count()) === 0)
      await page.keyboard.press('Escape')
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      mock.setCompanyUsersEmail(false)

      // Open -> detail
      await page.getByTestId('member-menu-2').click()
      await page.getByRole('menuitem', { name: U.members.menu.open, exact: true }).click()
      await page.waitForURL(/\/dashboard\/users\/2$/)
      await page.getByTestId('member-profile').waitFor({ timeout: 10000 })
      const prof = await page.getByTestId('member-profile').innerText()
      check(`[${tag}] detail: name, e-mail, role, activity`, prof.includes('Ivan') && prof.includes('@primjer-tvrtke.hr') && prof.includes(C.roles.viewer))
      check(`[${tag}] detail: month stats + actions`, (await page.getByTestId('member-month-stats').innerText()).includes('7') && (await page.getByTestId('detail-reset').count()) === 1 && (await page.getByTestId('detail-signout').count()) === 1 && (await page.getByTestId('detail-remove').count()) === 1)
      check(`[${tag}] detail: no horizontal overflow`, !(await overflow(page)))
      await page.screenshot({ path: path.join(outDir, `${tag}-detail.png`), fullPage: true })
      await page.getByTestId('detail-signout').click()
      await dlg.waitFor({ timeout: 8000 })
      mock.companyUsersCalls.length = 0
      await dlg.getByTestId('member-signout-confirm').click()
      await dlg.waitFor({ state: 'hidden', timeout: 8000 })
      check(`[${tag}] detail: sign out on all devices call`, mock.companyUsersCalls.some((c) => c.sub === 'sign-out' && c.id === 2))
      await ctx.close()

      // last admin badge
      {
        const lt = `${tag}-lastadmin`
        const { ctx: c2, page: p2 } = await newPage(browser, { lang, width, scenario: 'admin' })
        mock.setCompanyUsersLastAdmin(true)
        await p2.goto(`${BASE}/dashboard/users`, { waitUntil: 'networkidle' })
        await p2.getByTestId(row(1)).waitFor({ timeout: 10000 })
        check(`[${lt}] only admin -> "${U.members.lastAdminBadge}" badge`, (await p2.getByTestId(row(1)).innerText()).includes(U.members.lastAdminBadge))
        await p2.getByTestId('member-menu-2').click()
        await p2.getByRole('menuitem', { name: U.members.menu.edit, exact: true }).click()
        await p2.getByRole('dialog').waitFor({ timeout: 8000 })
        await p2.getByRole('dialog').locator('#member-edit-role').selectOption('admin')
        await p2.getByTestId('member-edit-save').click()
        await p2.getByRole('dialog').waitFor({ state: 'hidden', timeout: 8000 })
        check(`[${lt}] making a second admin works`, mock.companyUsersCalls.some((c) => c.method === 'PATCH' && c.body.role === 'admin'))
        await c2.close()
      }

      // ---- public reset page ----
      {
        const rt = `${lang}-${width}-reset-page`
        const { ctx: c3, page: p3 } = await newPage(browser, { lang, width, scenario: 'admin' })
        await p3.goto(`${BASE}/reset-password?token=${'a'.repeat(64)}`, { waitUntil: 'networkidle' })
        await p3.locator('#reset-password').waitFor({ timeout: 10000 })
        check(`[${rt}] page title "${A.resetPassword.title}"`, (await p3.innerText('body')).includes(A.resetPassword.title))
        await p3.locator('#reset-password').fill('Newpass-1234')
        await p3.locator('#reset-confirm').fill('Different-1234')
        await p3.getByRole('button', { name: A.resetPassword.submit, exact: true }).click()
        check(`[${rt}] mismatch error`, (await p3.getByTestId('reset-error').innerText()) === A.resetPassword.mismatch)
        await p3.locator('#reset-confirm').fill('Newpass-1234')
        await p3.getByRole('button', { name: A.resetPassword.submit, exact: true }).click()
        await p3.getByTestId('reset-done').waitFor({ timeout: 8000 })
        check(`[${rt}] success + link to sign in`, (await p3.getByTestId('reset-done').innerText()).includes(A.resetPassword.toLogin))
        await p3.goto(`${BASE}/reset-password?token=badtoken`, { waitUntil: 'networkidle' })
        await p3.locator('#reset-password').fill('Newpass-1234')
        await p3.locator('#reset-confirm').fill('Newpass-1234')
        await p3.getByRole('button', { name: A.resetPassword.submit, exact: true }).click()
        await p3.getByTestId('reset-error').waitFor({ timeout: 8000 })
        check(`[${rt}] invalid token -> translated error (${C.apiErrors.codes.invalid_or_expired_token})`, (await p3.getByTestId('reset-error').innerText()) === C.apiErrors.codes.invalid_or_expired_token)
        check(`[${rt}] no horizontal overflow`, !(await overflow(p3)))
        await p3.screenshot({ path: path.join(outDir, `${rt}.png`) })
        await c3.close()
      }

      // ---- dark mode sanity (en only to keep it quick) ----
      if (lang === 'en') {
        const dt = `${lang}-${width}-dark`
        const { ctx: c4, page: p4 } = await newPage(browser, { lang, width, scenario: 'admin', dark: true })
        await p4.goto(`${BASE}/dashboard/users`, { waitUntil: 'networkidle' })
        await p4.getByTestId(row(2)).waitFor({ timeout: 10000 })
        const isDark = await p4.evaluate(() => document.documentElement.classList.contains('dark'))
        const bgs = await p4.evaluate(`(() => { const lum = ${LUM}; const el = document.querySelector('[data-testid="company-users-card"]'); return [lum(getComputedStyle(document.body).backgroundColor), lum(getComputedStyle(el).backgroundColor)] })()`)
        check(`[${dt}] html.dark set; page + card backgrounds are dark`, isDark && bgs.every((x) => x < 0.35), JSON.stringify(bgs))
        const textLum = await p4.evaluate(`(() => { const lum = ${LUM}; return lum(getComputedStyle(document.querySelector('[data-testid="member-name-2"]')).color) })()`)
        check(`[${dt}] member name text is light`, textLum > 0.6, String(textLum))
        check(`[${dt}] no horizontal overflow`, !(await overflow(p4)))
        await p4.getByTestId('member-menu-2').click()
        await p4.getByRole('menuitem', { name: U.members.menu.resetPassword, exact: true }).click()
        const dd = p4.getByRole('dialog')
        await dd.waitFor({ timeout: 8000 })
        const dlgLum = await dd.evaluate((el, src) => (0, eval)(src)(getComputedStyle(el).backgroundColor), LUM)
        check(`[${dt}] dialog background is dark`, dlgLum < 0.35, String(dlgLum))
        await p4.screenshot({ path: path.join(outDir, `${dt}.png`) })
        await c4.close()
      }
    }
  }
  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
