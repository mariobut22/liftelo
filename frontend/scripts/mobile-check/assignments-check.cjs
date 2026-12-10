/* LOCATION ASSIGNMENTS UI TEST (Playwright + mocked API: mock.cjs).
 *   cd frontend && npx vite --port 5651 --strictPort &
 *   BASE=http://localhost:5651 NODE_PATH=$(npm root -g) node scripts/mobile-check/assignments-check.cjs <outDir outside repo> [width=390] [height=844] [lang=en] [--shots]
 * (exit 1 on failure; screenshots in outDir). Covers: admin "Assignments" screen (summary chips with counts, search, filters, select + bulk assign /
 * unassign payloads, inactive-assignee warning), location profile (admin select saves via PUT, technician read-only, header chip), locations list
 * (badge + Mine / All / Unassigned filter), Home card "My RMS" (mine first and highlighted, others collapsed), RMS overview marker + "only mine",
 * RMS form picker (mine first, nothing hidden), unavailable server (everything hidden), viewer (nothing extra), dark mode, no overflow, no page errors. */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/assignments-check', W = '390', H = '844', lang = 'en'] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const width = Number(W)
const height = Number(H)
const BASE = process.env.BASE || 'http://localhost:5651'
fs.mkdirSync(outDir, { recursive: true })
const A = require(`../../src/locales/${lang}/assignments.json`)
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }

;(async () => {
  const browser = await chromium.launch()
  const tag = `${W}_${lang}`
  async function open(role, url, { assign, scheme = 'light', deadlines } = {}) {
    mock.setAuthed(true)
    mock.setLanguage(lang)
    mock.setAssignments(assign === undefined ? { 1: 21, 2: mock.getUserId() } : assign)
    mock.setDeadlines(deadlines || null)
    const ctx = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: 2, isMobile: width < 1024, hasTouch: width < 1024, colorScheme: scheme,
      userAgent: width < 1024 ? devices['iPhone 13'].userAgent : undefined,
    })
    await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
    await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '.tsqd-parent-container{display:none!important}'
      document.head.appendChild(style)
    }))
    await ctx.route('**/api/**', (route) => mock.handle(route, role))
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
    await page.goto(BASE + url, { waitUntil: 'networkidle' })
    return { ctx, page }
  }
  const noOverflow = async (page, name) => {
    const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(`${name}: no horizontal overflow`, o <= 1, String(o))
  }
  const shot = (page, name) => page.screenshot({ path: path.join(outDir, `${tag}_${name}.png`), fullPage: name.includes('list') })
  const me = () => mock.getUserId()

  // ---- admin: assignments screen
  {
    const { ctx, page } = await open('admin', '/dashboard/assignments', { assign: { 1: 21, 2: 21 } })
    await page.locator('[data-testid=assignments-summary]').waitFor()
    check('admin: title', (await page.locator('h1').innerText()) === A.page.title)
    check('admin: unassigned count = 1 (location 3)', (await page.locator('[data-testid=count-unassigned]').innerText()) === '1')
    check('admin: Ivan has 2 locations, Petra 0', (await page.locator('[data-testid=count-person-21]').innerText()) === '2' && (await page.locator('[data-testid=count-person-22]').innerText()) === '0')
    check('admin: 3 rows', await page.locator('[data-testid=assignment-row]').count() === 3)
    await shot(page, 'admin_list')
    await page.locator('[data-testid=filter-unassigned]').click()
    check('admin: filter unassigned -> 1 row', await page.locator('[data-testid=assignment-row]').count() === 1)
    await page.locator('[data-testid=filter-person-21]').click()
    check('admin: filter person Ivan -> 2 rows with his badge', await page.locator('[data-testid=assignment-row]').count() === 2 && await page.locator('[data-testid=assignment-row] [data-assignee="21"]').count() === 2)
    await page.locator('[data-testid=filter-all]').click()
    await page.locator('[data-testid=assignments-search]').fill('lokacija 3')
    check('admin: search narrows the list', await page.locator('[data-testid=assignment-row]').count() === 1)
    await page.locator('[data-testid=assignments-search]').fill('')
    check('admin: assign bar hidden without selection', await page.locator('[data-testid=assign-bar]').count() === 0)
    await page.locator('[data-testid=select-all-shown]').check()
    check('admin: select all shown -> 3 selected', (await page.locator('[data-testid=assign-selected]').innerText()).includes('3'))
    await page.locator('[data-testid=select-all-shown]').uncheck()
    check('admin: unselect all hides the bar', await page.locator('[data-testid=assign-bar]').count() === 0)
    await page.locator('[data-testid=assignment-row][data-location-id="3"]').locator('input[type=checkbox]').check()
    check('admin: bar shows with 1 selected; assign disabled until a person is chosen', await page.locator('[data-testid=assign-bar]').isVisible() && await page.locator('[data-testid=assign-apply]').isDisabled())
    await page.locator('[data-testid=assign-target]').selectOption('22')
    await shot(page, 'admin_bar')
    await noOverflow(page, 'admin assignments')
    await page.locator('[data-testid=assign-apply]').click()
    await page.waitForFunction(() => document.querySelector('[data-testid=count-person-22]')?.textContent === '1')
    const bulk = mock.assignCalls.find((c) => c.kind === 'bulk')
    check('admin: bulk payload {user_id:22, location_ids:[3]}', bulk && bulk.body.user_id === 22 && JSON.stringify(bulk.body.location_ids) === '[3]', JSON.stringify(mock.assignCalls))
    check('admin: counts updated (unassigned 0, Petra 1) and selection cleared', (await page.locator('[data-testid=count-unassigned]').innerText()) === '0' && await page.locator('[data-testid=assign-bar]').count() === 0)
    await page.locator('[data-testid=assignment-row]').first().locator('input[type=checkbox]').check()
    await page.locator('[data-testid=assign-remove]').click()
    await page.waitForFunction(() => document.querySelector('[data-testid=count-unassigned]')?.textContent === '1')
    const un = mock.assignCalls.filter((c) => c.kind === 'bulk').pop()
    check('admin: unassign payload user_id null', un && un.body.user_id === null)
    await ctx.close()
  }

  // ---- admin: inactive warning
  {
    const { ctx, page } = await open('admin', '/dashboard/assignments', { assign: { 1: 21, 3: 99 } })
    await page.locator('[data-testid=inactive-warning]').waitFor()
    check('admin: inactive-assignee warning with count', (await page.locator('[data-testid=inactive-warning]').innerText()).includes('1'))
    await page.locator('[data-testid=inactive-show]').click()
    check('admin: "show" filters to the stale location', await page.locator('[data-testid=assignment-row]').count() === 1)
    await shot(page, 'admin_inactive')
    await ctx.close()
  }

  // ---- technician: not allowed on the admin screen, list badge + filter
  {
    const { ctx, page } = await open('technician', '/dashboard/assignments', { assign: { 1: me(), 2: 21 } })
    await page.waitForURL('**/dashboard/locations')
    check('technician: assignments page redirects to the locations list', page.url().endsWith('/dashboard/locations'))
    await page.locator('[data-testid=assignee-filter]').waitFor()
    check('technician: no nav item "Assignments"', await page.locator('a[href="/dashboard/assignments"]').count() === 0)
    check('technician: no "Assignments" button on the list', await page.locator('[data-testid=locations-assignments-button]').count() === 0)
    check('technician: badges (mine highlighted)', await page.locator('[data-testid=assignee-badge][data-mine=true]').count() >= 1 && await page.locator('[data-testid=assignee-badge][data-mine=false]').count() >= 1)
    await shot(page, 'tech_list_all')
    await page.locator('[data-testid=assignee-filter-mine]').click()
    check('technician: filter Mine -> only my location', await page.locator('[data-testid=assignee-badge][data-mine=true]').count() >= 1 && await page.locator('[data-testid=assignee-badge][data-mine=false]').count() === 0)
    await shot(page, 'tech_list_mine')
    await page.locator('[data-testid=assignee-filter-unassigned]').click()
    check('technician: filter Unassigned -> location 3 only', (await page.locator('main').innerText()).includes('Lokacija 3') && !(await page.locator('main').innerText()).includes('Lokacija 2'))
    await noOverflow(page, 'technician list')
    await ctx.close()
  }

  // ---- admin: locations list has the button + nav item
  {
    const { ctx, page } = await open('admin', '/dashboard/locations')
    await page.locator('[data-testid=locations-assignments-button]').waitFor()
    check('admin: button "Assignments" on the locations list', true)
    await page.locator('[data-testid=locations-assignments-button]').click()
    await page.waitForURL('**/dashboard/assignments')
    check('admin: button opens /dashboard/assignments', page.url().endsWith('/dashboard/assignments'))
    await ctx.close()
  }

  // ---- location profile: admin selector, technician read-only
  {
    const { ctx, page } = await open('admin', '/dashboard/locations/2#info', { assign: { 2: 21 } })
    await page.locator('[data-testid=assignee-select]').waitFor()
    check('admin profile: select shows the current person', (await page.locator('[data-testid=assignee-select]').inputValue()) === '21')
    check('admin profile: options = none + 4 people', await page.locator('[data-testid=assignee-select] option').count() === 5)
    check('admin profile: header chip with the assignee', await page.locator('[data-testid=chip-assignee]').count() === 1)
    await shot(page, 'profile_admin')
    await page.locator('[data-testid=assignee-select]').selectOption('22')
    await page.waitForFunction(() => document.querySelector('[data-testid=assignee-select]')?.value === '22')
    const single = mock.assignCalls.find((c) => c.kind === 'single')
    check('admin profile: PUT /locations/2/assignee {user_id:22}', single && single.location_id === 2 && single.body.user_id === 22, JSON.stringify(mock.assignCalls))
    await page.locator('[data-testid=assignee-select]').selectOption('')
    await page.waitForFunction(() => document.querySelector('[data-testid=assignee-select]')?.value === '')
    check('admin profile: "Not assigned" sends user_id null', mock.assignCalls.filter((c) => c.kind === 'single').pop().body.user_id === null)
    await noOverflow(page, 'admin profile')
    await ctx.close()
  }
  {
    const { ctx, page } = await open('technician', '/dashboard/locations/2#info', { assign: { 2: me() } })
    await page.locator('[data-testid=assignee-section]').waitFor()
    check('technician profile: read-only (no select), shows my badge', await page.locator('[data-testid=assignee-select]').count() === 0 && await page.locator('[data-testid=assignee-section] [data-mine=true]').count() === 1)
    check('technician profile: chip in header marked mine', await page.locator('[data-testid=chip-assignee] [data-mine=true]').count() === 1)
    await shot(page, 'profile_tech')
    await ctx.close()
  }

  // ---- Home card "My RMS"
  {
    const loc = (id, name, extra = {}) => ({ id, name, ...extra })
    const mine = { id: me(), name: 'Marijana Kovačević' }
    const deadlines = {
      year: 2026, month: 11, days_in_month: 30, days_left: 4, urgency: 'warning', expected: 3, done: 0, missing_count: 3, overdue_count: 1, assignments_available: true,
      missing_locations: [loc(1, 'Zgrada Moja 1', { assignee: mine, assigned_to_me: true }), loc(2, 'Zgrada Druga 2', { assignee: { id: 21, name: 'Ivan Horvat' }, assigned_to_me: false }), loc(3, 'Zgrada Nedodijeljena 3', { assignee: null, assigned_to_me: false })],
      overdue_locations: [{ ...loc(1, 'Zgrada Moja 1', { assignee: mine, assigned_to_me: true }), year: 2026, month: 10 }],
      mine: { assigned_count: 2, expected: 2, done: 1, missing_count: 1, overdue_count: 1, missing_locations: [loc(1, 'Zgrada Moja 1', { assignee: mine, assigned_to_me: true })], overdue_locations: [{ ...loc(1, 'Zgrada Moja 1', { assignee: mine, assigned_to_me: true }), year: 2026, month: 10 }] },
    }
    const { ctx, page } = await open('technician', '/dashboard', { deadlines })
    await page.locator('[data-testid=rms-deadlines-mine]').waitFor()
    check('home: "My RMS" section is first with progress 1 of 2', (await page.locator('[data-testid=rms-deadlines-mine-progress]').innerText()) === A.deadlines.mineProgress.replace('{{done}}', '1').replace('{{expected}}', '2'))
    check('home: my row highlighted (data-mine), overdue marker', await page.locator('[data-testid=rms-deadlines-mine-row][data-mine=true]').count() === 1 && await page.locator('[data-testid=rms-deadlines-mine-row][data-overdue=true]').count() === 1)
    check('home: other locations collapsed in <details>', await page.locator('[data-testid=rms-deadlines-others]').evaluate((el) => !el.open))
    check('home: summary "N locations assigned to you" (2) links to the filtered list', (await page.locator('[data-testid=my-locations-summary]').innerText()).includes('2') && (await page.locator('[data-testid=my-locations-summary]').getAttribute('href')).includes('assignee=mine'))
    await shot(page, 'home_mine_collapsed')
    await page.locator('[data-testid=rms-deadlines-others] summary').click()
    check('home: expanding shows the 2 other rows, one with the assignee name', await page.locator('[data-testid=rms-deadlines-row]').count() === 2 && await page.locator('[data-testid=rms-deadlines-assignee]').count() === 1)
    await shot(page, 'home_mine_expanded')
    await noOverflow(page, 'home')
    await ctx.close()
  }
  {
    const { ctx, page } = await open('technician', '/dashboard', {
      deadlines: {
        year: 2026, month: 11, days_in_month: 30, days_left: 10, urgency: 'normal', expected: 2, done: 1, missing_count: 1, overdue_count: 0, assignments_available: true,
        missing_locations: [{ id: 2, name: 'Zgrada Druga 2', assignee: { id: 21, name: 'Ivan Horvat' }, assigned_to_me: false }], overdue_locations: [],
        mine: { assigned_count: 1, expected: 1, done: 1, missing_count: 0, overdue_count: 0, missing_locations: [], overdue_locations: [] },
      },
    })
    await page.locator('[data-testid=rms-deadlines-mine]').waitFor()
    check('home: all my locations done -> green note', await page.locator('[data-testid=rms-deadlines-mine-done]').count() === 1)
    await shot(page, 'home_mine_done')
    await ctx.close()
  }
  {
    const { ctx, page } = await open('technician', '/dashboard', {
      deadlines: {
        year: 2026, month: 11, days_in_month: 30, days_left: 10, urgency: 'normal', expected: 1, done: 0, missing_count: 1, overdue_count: 0, assignments_available: true,
        missing_locations: [{ id: 2, name: 'Zgrada Druga 2', assignee: { id: 21, name: 'Ivan Horvat' }, assigned_to_me: false }], overdue_locations: [],
        mine: { assigned_count: 0, expected: 0, done: 0, missing_count: 0, overdue_count: 0, missing_locations: [], overdue_locations: [] },
      },
    })
    await page.locator('[data-testid=my-locations-empty]').waitFor()
    check('home: nothing assigned (others have locations) -> empty state, no summary link', await page.locator('[data-testid=my-locations-summary]').count() === 0 && (await page.locator('[data-testid=my-locations-empty]').innerText()).includes(A.home.emptyTitle))
    await shot(page, 'home_mine_empty')
    await noOverflow(page, 'home empty')
    await ctx.close()
  }
  {
    const { ctx, page } = await open('technician', '/dashboard/locations?mine=1', { assign: { 1: me(), 2: 21 } })
    await page.locator('[data-testid=assignee-filter]').waitFor()
    check('notification deep link /dashboard/locations?mine=1 opens the Mine filter', (await page.locator('[data-testid=assignee-filter-mine]').getAttribute('aria-pressed')) === 'true' && await page.locator('[data-testid=assignee-badge][data-mine=false]').count() === 0)
    await ctx.close()
  }
  {
    const { ctx, page } = await open('technician', '/dashboard', { scheme: 'dark', deadlines: {
      year: 2026, month: 11, days_in_month: 30, days_left: 10, urgency: 'normal', expected: 1, done: 0, missing_count: 1, overdue_count: 0, assignments_available: true,
      missing_locations: [], overdue_locations: [], mine: { assigned_count: 3, expected: 1, done: 0, missing_count: 1, overdue_count: 0, missing_locations: [], overdue_locations: [] } } })
    await page.locator('[data-testid=my-locations-summary]').waitFor()
    await shot(page, 'home_summary_dark')
    await ctx.close()
  }

  // ---- RMS overview
  {
    const { ctx, page } = await open('technician', '/dashboard/rms-overview?mine=1', { assign: { 1: me() } })
    await page.locator('[data-testid=overview-mine-only]').waitFor()
    check('overview: ?mine=1 preselects "only my locations"', await page.locator('[data-testid=overview-mine-only]').isChecked())
    check('overview: marker on my row', await page.locator('[data-testid=overview-mine-marker]').count() === 1)
    await shot(page, 'overview_mine')
    await page.locator('[data-testid=overview-mine-only]').uncheck()
    check('overview: unchecking shows the other locations too (nothing hidden)', await page.locator('[data-testid=overview-mine-marker]').count() === 1 && (await page.locator('tbody tr').count()) >= 2)
    await ctx.close()
  }

  // ---- RMS form picker: mine first
  {
    const { ctx, page } = await open('technician', '/dashboard/rms/new', { assign: { 3: me() } })
    await page.locator('#rms-address').waitFor()
    await page.locator('#rms-address').click()
    const items = page.locator('form ul li')
    check('rms form: empty search suggests my location (Lokacija 3)', await items.count() === 1 && (await items.first().innerText()).includes('Lokacija 3'))
    await page.locator('#rms-address').fill('Ulica')
    const texts = await items.allInnerTexts()
    check('rms form: search shows all matches, my location FIRST, nothing hidden', texts.length === 3 && texts[0].includes('Lokacija 3'), JSON.stringify(texts))
    await shot(page, 'rms_picker')
    await ctx.close()
  }

  // ---- unavailable server
  {
    const { ctx, page } = await open('admin', '/dashboard/locations', { assign: null })
    await page.locator('[data-testid=locations-import-button]').waitFor()
    check('unavailable: no assignments button, no filter, no badge column', await page.locator('[data-testid=locations-assignments-button]').count() === 0 && await page.locator('[data-testid=assignee-filter]').count() === 0)
    check('unavailable: no nav item', await page.locator('a[href="/dashboard/assignments"]').count() === 0)
    await page.goto(BASE + '/dashboard/assignments', { waitUntil: 'networkidle' })
    await page.locator('[data-testid=assignments-unavailable]').waitFor()
    check('unavailable: page says so', (await page.locator('[data-testid=assignments-unavailable]').innerText()) === A.page.unavailable)
    await page.goto(BASE + '/dashboard/locations/1#info', { waitUntil: 'networkidle' })
    check('unavailable: no selector on the profile', await page.locator('[data-testid=assignee-section]').count() === 0)
    await ctx.close()
  }

  // ---- viewer: nothing extra
  {
    const { ctx, page } = await open('viewer', '/dashboard/locations', { assign: { 1: 21 } })
    await page.locator('h1').waitFor()
    await page.waitForTimeout(400)
    check('viewer: no filter and no badges', await page.locator('[data-testid=assignee-filter]').count() === 0 && await page.locator('[data-testid=assignee-badge]').count() === 0)
    await page.goto(BASE + '/dashboard/locations/1#info', { waitUntil: 'networkidle' })
    check('viewer: no responsible-technician section', await page.locator('[data-testid=assignee-section]').count() === 0)
    await ctx.close()
  }

  // ---- dark mode
  {
    const { ctx, page } = await open('admin', '/dashboard/assignments', { assign: { 1: 21, 3: 99 }, scheme: 'dark' })
    await page.locator('[data-testid=assignments-summary]').waitFor()
    check('dark: html.dark', await page.evaluate(() => document.documentElement.classList.contains('dark')))
    const bright = await page.evaluate(() => {
      const bad = []
      document.querySelectorAll('[data-testid=assignment-row], [data-testid=assignments-summary] button, [data-testid=inactive-warning]').forEach((el) => {
        const m = /rgba?\((\d+), (\d+), (\d+)/.exec(getComputedStyle(el).backgroundColor)
        if (m && Number(m[1]) > 225 && Number(m[2]) > 225 && Number(m[3]) > 225) bad.push(el.getAttribute('data-testid'))
      })
      return bad
    })
    check('dark: no near-white surfaces on the assignments screen', bright.length === 0, JSON.stringify(bright))
    await page.locator('[data-testid=assignment-row]').first().locator('input[type=checkbox]').check()
    await shot(page, 'admin_dark')
    await ctx.close()
  }

  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
