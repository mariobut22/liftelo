/* DEVICE-LOCAL DRAFTS UI TEST (Playwright + mock.cjs; the browser's own IndexedDB, no fake-indexeddb needed).
 *   cd frontend && npx vite --port 5621 --strictPort &
 *   BASE=http://localhost:5621 NODE_PATH=$(npm root -g) node scripts/mobile-check/drafts-check.cjs <outDir outside repo> [width=375] [height=812] [lang=en]   (exit 1 on failure)
 * Covers: RMS / intervention are PAGES (/dashboard/rms/new[/:id], /dashboard/interventions/new[/:id]), presets from QR landing and
 * location profile, browser back; empty form creates NO draft; autosave (1 s) incl. signatures + photo; reload restores everything (signature pads are
 * re-drawn, editable, nothing locked); Drafts list + nav badge + Home card; delete with confirmation; submit removes the draft and re-uses its
 * client_request_id; a refused submit keeps it; offline -> outbox entry with the same id, draft removed only after the outbox write; 60-day cleanup;
 * open-fault refresh keeps still-open answers and silently drops closed ones; per-user scoping; "not saved on this device" hint; quota -> draft kept without photos. */
const { chromium, devices } = require('playwright')
const fs = require('fs')
const path = require('path')
const mock = require('./mock.cjs')

const [outDir = '/tmp/drafts-check', W = '375', H = '812', lang = 'en'] = process.argv.slice(2)
const width = Number(W)
const height = Number(H)
const BASE = process.env.BASE || 'http://localhost:5621'
fs.mkdirSync(outDir, { recursive: true })
const DR = require(`../../src/locales/${lang}/drafts.json`)
const FND = require(`../../src/locales/${lang}/findings.json`)
let failures = 0
let passes = 0
const check = (name, ok, extra = '') => { if (ok) passes += 1; else failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// a real 64x64 RGB PNG (a gradient) built here with zlib, so the image pipeline accepts it
const zlib = require('zlib')
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]) }
const makePng = (w = 64, h = 64) => {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = (x * 4) & 255; raw[o + 1] = (y * 4) & 255; raw[o + 2] = 128 } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const PNG_BUF = makePng()
const DAY = 24 * 3600 * 1000

;(async () => {
  const browser = await chromium.launch()
  const tag = `${W}_${lang}`

  async function newSession({ noIdb = false, quota = false } = {}) {
    mock.setAuthed(true)
    mock.setLanguage(lang)
    mock.setUserId(1)
    mock.resetFindings()
    const srv = { posts: [], signs: [], nextId: 700, rmsStatus: 201, photoPosts: 0 }
    const ctx = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: 2, isMobile: width < 1024, hasTouch: width < 1024,
      userAgent: width < 1024 ? devices['iPhone 13'].userAgent : undefined,
    })
    await ctx.addInitScript((l) => localStorage.setItem('liftelo_language', l), lang)
    await ctx.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => !window.__off })
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.textContent = '.tsqd-parent-container{display:none!important}'
        document.head.appendChild(style)
      })
    })
    if (noIdb) await ctx.addInitScript(() => { Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }) })
    if (quota) {
      // the browser "has no room" for anything that carries photos: put() of such a draft throws QuotaExceededError
      await ctx.addInitScript(() => {
        const original = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, key) {
          if (value && Array.isArray(value.photos) && value.photos.length > 0) throw new DOMException('full', 'QuotaExceededError')
          return original.call(this, value, key)
        }
      })
    }
    await ctx.route('**/api/**', (route) => mock.handle(route, 'technician'))
    await ctx.route('**/api/**', async (route) => {
      const req = route.request()
      const p = new URL(req.url()).pathname
      const method = req.method()
      const ok = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
      if (method === 'POST' && (p === '/api/rms-visits' || p === '/api/interventions')) {
        srv.posts.push({ url: p, body: req.postData() || '' })
        if (srv.rmsStatus !== 201 && p === '/api/rms-visits') return ok({ error: 'x', code: 'service_disabled_technician' }, srv.rmsStatus)
        return ok({ id: srv.nextId++ }, p === '/api/rms-visits' ? 201 : 200)
      }
      if (method === 'POST' && /^\/api\/interventions\/\d+\/photos$/.test(p)) { srv.photoPosts += 1; return ok({ photo: { id: 1, file_path: '/uploads/x.jpg', kind: 'other', caption: '', taken_at: null } }) }
      if (method === 'POST' && /^\/api\/reports\/(rms|intervention)\/\d+\/sign$/.test(p)) { srv.signs.push(p); return ok({ ok: true }) }
      return route.fallback()
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { failures += 1; console.log('FAIL  PAGEERROR ' + e.message) })
    const shot = (name) => page.screenshot({ path: path.join(outDir, `${tag}_${name}.png`) })
    const overflow = async (name) => {
      const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      check(`no horizontal overflow on ${name}`, o <= 1, String(o))
    }
    return { ctx, page, shot, overflow, srv }
  }

  const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(120) } return false }
  const helpers = (page) => {
    const drafts = () => page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('liftelo-drafts')
      open.onsuccess = () => {
        if (!open.result.objectStoreNames.contains('drafts')) return resolve([])
        const q = open.result.transaction('drafts').objectStore('drafts').getAll()
        q.onsuccess = () => resolve(q.result.map((r) => ({ key: r.key, id: r.id, kind: r.kind, userId: r.userId, companyId: r.companyId, createdAt: r.createdAt, updatedAt: r.updatedAt, title: r.title, date: r.date, progress: r.progress, photos: r.photos.length, photoBytes: r.photos.reduce((n, x) => n + (x.blob ? x.blob.size : 0), 0), photosDropped: Boolean(r.photosDropped), techSig: r.data && r.data.techSignature ? r.data.techSignature.length : 0, clientSig: r.data && r.data.client && r.data.client.signature ? r.data.client.signature.length : 0, client: r.data && r.data.client, data: r.data })))
        q.onerror = () => resolve([])
      }
      open.onerror = () => resolve([])
    }))
    const outbox = () => page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('liftelo-offline')
      open.onsuccess = () => {
        const q = open.result.transaction('outbox').objectStore('outbox').getAll()
        q.onsuccess = () => resolve(q.result.map((i) => ({ id: i.id, kind: i.kind, label: i.label })))
      }
      open.onerror = () => resolve([])
    }))
    const putRaw = (record) => page.evaluate((rec) => new Promise((resolve, reject) => {
      const open = indexedDB.open('liftelo-drafts')
      open.onsuccess = () => {
        const tx = open.result.transaction('drafts', 'readwrite')
        tx.objectStore('drafts').put(rec)
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => reject(tx.error)
      }
    }), record)
    const toastText = async () => (await page.locator('[data-sonner-toast]').allInnerTexts()).join(' | ')
    const draw = async (canvasLocator) => {
      await canvasLocator.scrollIntoViewIfNeeded()
      const b = await canvasLocator.boundingBox()
      await page.mouse.move(b.x + 20, b.y + 20); await page.mouse.down()
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 }); await page.mouse.move(b.x + b.width - 20, b.y + 30, { steps: 6 }); await page.mouse.up()
    }
    const inked = (canvasLocator) => canvasLocator.evaluate((c) => {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && d[i] < 200) return true
      return false
    })
    const goOffline = () => page.evaluate(() => { window.__off = true; window.dispatchEvent(new Event('offline')) })
    const goOnline = () => page.evaluate(() => { window.__off = false; window.dispatchEvent(new Event('online')) })
    return { drafts, outbox, putRaw, toastText, draw, inked, goOffline, goOnline }
  }
  const rmsLocation = async (page) => {
    await page.fill('#rms-address', 'Lokacija 2')
    await page.locator('li', { hasText: 'Lokacija 2' }).first().click().catch(() => {})
    await page.locator('#rms-address').blur()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=rms-form-page] form select').length >= 2)
  }

  // =============================== 1. RMS: page, empty form, autosave, reload restore
  {
    const { ctx, page, shot, overflow, srv } = await newSession()
    const h = helpers(page)
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    check('home: no drafts card and no drafts yet', (await page.locator('[data-testid=home-drafts-card]').count()) === 0)

    // the entry points lead to a PAGE, not a dialog
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    await page.click('[data-testid=today-new-rms]')
    await page.waitForSelector('[data-testid=rms-form-page]')
    check('"New RMS" opens a PAGE at /dashboard/rms/new (no dialog)', new URL(page.url()).pathname === '/dashboard/rms/new' && (await page.locator('[role=dialog]').count()) === 0)
    check('page shows the autosave note', (await page.locator('[data-testid=draft-status]').innerText()).includes(DR.status.autosave.slice(0, 20)))
    await shot('rms_new')
    await overflow('RMS page')
    // untouched / empty form: no draft, even after tapping around
    await page.click('[data-testid=rms-form-page] h1')
    await sleep(1800)
    check('empty untouched form creates NO draft', (await h.drafts()).length === 0)
    await page.fill('#rms-notes', 'x')
    await page.fill('#rms-notes', '')
    await sleep(1800)
    check('typing and clearing again still creates NO draft', (await h.drafts()).length === 0)
    // browser back leaves the form without any question
    await page.goBack()
    check('browser back leaves the form (no "are you sure")', new URL(page.url()).pathname === '/dashboard/home' && (await page.locator('[role=dialog]').count()) === 0)
    check('empty form left: no "saved as draft" toast and still no draft', !(await h.toastText()).includes(DR.toast.saved) && (await h.drafts()).length === 0)

    // fill a real form
    await page.goto(BASE + '/dashboard/rms/new', { waitUntil: 'networkidle' })
    await rmsLocation(page)
    await page.waitForSelector('[data-testid=open-faults-summary]')
    await page.selectOption('select[name="items.0.status"]', { index: 1 })
    await page.fill('input[name="items.0.comment"]', 'Draft comment A')
    await page.fill('#rms-notes', 'Notes in a draft')
    await page.fill('#rms-period', '11/26')
    const answers = page.locator('[data-testid=rms-fault-answers]')
    await answers.nth(0).locator('[data-testid=fault-answer-waiting_part]').check()
    await answers.nth(1).locator('[data-testid=fault-answer-still_present]').check()
    check('draft is written within ~1 s of the last change', await waitFor(async () => (await h.drafts()).length === 1, 4000))
    let d = (await h.drafts())[0]
    check('draft id is the client_request_id UUID, kind rms, title = location name', Boolean(d) && d.kind === 'rms' && d.title === 'Lokacija 2' && /^[0-9a-f-]{20,}$/.test(d.id), JSON.stringify(d && { id: d.id, kind: d.kind, title: d.title }))
    check('URL moved to /dashboard/rms/new/<id> without losing the form', new URL(page.url()).pathname === `/dashboard/rms/new/${d.id}` && (await page.inputValue('#rms-notes')) === 'Notes in a draft')
    check('status line says saved as a draft', await waitFor(async () => (await page.locator('[data-testid=draft-status]').getAttribute('data-state')) === 'saved') && (await page.locator('[data-testid=draft-status]').innerText()).includes(DR.status.saved.split('{{')[0].trim()), await page.locator('[data-testid=draft-status]').innerText())
    const idA = d.id
    const addressBefore = await page.inputValue('#rms-address')
    // signatures + client details
    const canvases = page.locator('[data-testid=rms-form-page] canvas')
    await h.draw(canvases.nth(0))
    await h.draw(canvases.nth(1))
    await page.fill('#rms-signer-name', 'Pero Klijent')
    await page.fill('#rms-signer-role', 'Upravitelj')
    check('signatures + client name/role reach the draft', await waitFor(async () => { const x = (await h.drafts())[0]; return x && x.techSig > 200 && x.clientSig > 200 && x.client.name === 'Pero Klijent' }, 4000))
    check('drawing a signature locks nothing (no signed banner, nothing POSTed)', srv.posts.length === 0 && srv.signs.length === 0 && (await page.locator('[data-testid=rms-form-page] .bg-emerald-50').count()) === 0)
    d = (await h.drafts())[0]
    check('progress hint: location + technician signature + client signature = 3 of 3', d.progress && d.progress.done === 3 && d.progress.total === 3, JSON.stringify(d.progress))
    await shot('rms_filled')

    // ---- reload: everything comes back
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=rms-form-page] form select')
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=rms-form-page] canvas').length >= 2)
    check('reload on /new/<id> restores location, notes, period, comment, status', (await page.inputValue('#rms-address')) === addressBefore && (await page.inputValue('#rms-notes')) === 'Notes in a draft' && (await page.inputValue('#rms-period')) === '11/26' && (await page.inputValue('input[name="items.0.comment"]')) === 'Draft comment A' && (await page.inputValue('select[name="items.0.status"]')) !== 'O.K.', JSON.stringify([await page.inputValue('#rms-address'), addressBefore, await page.inputValue('#rms-notes'), await page.inputValue('#rms-period'), await page.inputValue('input[name="items.0.comment"]'), await page.inputValue('select[name="items.0.status"]')]))
    check('reload restores the answers to the open faults', await waitFor(async () => (await page.locator('[data-testid=fault-answer-waiting_part]:checked').count()) === 1 && (await page.locator('[data-testid=fault-answer-still_present]:checked').count()) === 1))
    const c2 = page.locator('[data-testid=rms-form-page] canvas')
    check('technician signature pad is RE-DRAWN from the draft', await waitFor(async () => h.inked(c2.nth(0))))
    check('client signature pad is RE-DRAWN and name / role are back', await waitFor(async () => h.inked(c2.nth(1))) && (await page.inputValue('#rms-signer-name')) === 'Pero Klijent' && (await page.inputValue('#rms-signer-role')) === 'Upravitelj')
    check('restored form is not locked / finalized (no signed banner, fields enabled, nothing POSTed)', (await page.locator('#rms-notes').isEnabled()) && srv.posts.length === 0 && srv.signs.length === 0)
    check('reopening a draft changes nothing on its own (updatedAt unchanged after 2 s)', await (async () => { const before = (await h.drafts())[0].updatedAt; await sleep(2000); return (await h.drafts())[0].updatedAt === before })())
    // signature still editable / clearable after the restore
    await page.locator('[data-testid=rms-form-page] button', { hasText: require(`../../src/locales/${lang}/common.json`).actions.clear }).first().click()
    check('restored signature can be cleared (pad empty again, draft updated)', !(await h.inked(c2.nth(0))) && (await waitFor(async () => (await h.drafts())[0].techSig === 0, 4000)))
    await h.draw(c2.nth(0))
    check('and drawn again', (await h.inked(c2.nth(0))) && (await waitFor(async () => (await h.drafts())[0].techSig > 200, 4000)))
    check('the draft kept its id across the reload (idempotency key)', (await h.drafts())[0].id === idA && (await h.drafts()).length === 1)

    // ---- leaving keeps the draft, no question, a toast says so
    await page.click('[data-testid=form-back]')
    await page.waitForURL((u) => !u.pathname.includes('/rms/new/'))
    check('Back leaves the form, no confirmation dialog', (await page.locator('[role=dialog]').count()) === 0)
    check('toast "Saved as a draft"', await waitFor(async () => (await h.toastText()).includes(DR.toast.saved), 3000), await h.toastText())

    // ---- Drafts list, badge, home card
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    check('home card lists the draft', await waitFor(async () => (await page.locator('[data-testid=home-draft-row]').count()) === 1))
    if (width < 1024) { await page.click('button[aria-label]:has(svg.lucide-menu), header button:has(svg.lucide-menu)').catch(() => {}); await sleep(300) }
    const badge = page.locator('[data-testid=drafts-badge]:visible').first()
    check('main navigation shows the Drafts item with a count badge "1"', await waitFor(async () => (await badge.count()) === 1 && (await badge.innerText()) === '1'), String(await badge.count()))
    await shot('home_with_draft')
    await page.goto(BASE + '/dashboard/drafts', { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=draft-card]')
    const card = page.locator('[data-testid=draft-card]').first()
    const cardText = await card.innerText()
    check('draft card: type, location, date, last edited, progress', cardText.includes(DR.kind.rms) && cardText.includes('Lokacija 2') && cardText.includes(DR.card.lastEdited.split('{{')[0].trim()) && cardText.includes(DR.card.progress.replace('{{done}}', '3').replace('{{total}}', '3')) && /\d{1,2}[./]\s?\d{1,2}[./]\s?\d{4}/.test(cardText), cardText.replace(/\n/g, ' | '))
    await shot('drafts_list')
    await overflow('Drafts list')
    // delete: cancel keeps, confirm removes
    await card.locator('[data-testid=draft-delete]').click()
    check('delete asks for confirmation', (await page.locator('[role=dialog]').count()) === 1 && (await page.locator('[role=dialog]').innerText()).includes(DR.delete.title))
    await page.locator('[role=dialog] button', { hasText: DR.delete.cancel }).click()
    check('"keep" leaves the draft', (await h.drafts()).length === 1)
    await card.locator('[data-testid=draft-delete]').click()
    await page.click('[data-testid=draft-delete-confirm]')
    check('confirmed delete removes the draft from storage and the list', await waitFor(async () => (await h.drafts()).length === 0 && (await page.locator('[data-testid=draft-card]').count()) === 0) && (await page.locator('[data-testid=drafts-empty]').count()) === 1)
    await ctx.close()
  }

  // =============================== 2. open-fault refresh, submit, refused submit, outbox, no loss
  {
    const { ctx, page, shot, srv } = await newSession()
    const h = helpers(page)
    await page.goto(BASE + '/dashboard/rms/new', { waitUntil: 'networkidle' })
    await rmsLocation(page)
    await page.waitForSelector('[data-testid=rms-fault-answers]')
    const answers = page.locator('[data-testid=rms-fault-answers]')
    await answers.nth(0).locator('[data-testid=fault-answer-waiting_part]').check()
    await answers.nth(1).locator('[data-testid=fault-answer-in_progress]').check()
    await page.fill('#rms-notes', 'Refresh test')
    await waitFor(async () => (await h.drafts()).length === 1)
    const id1 = (await h.drafts())[0].id
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    // somebody closes fault 4 (Lift B) meanwhile
    mock.setFindingState(4, 'resolved')
    await page.goto(BASE + '/dashboard/drafts', { waitUntil: 'networkidle' })
    await page.locator('[data-testid=draft-open]').first().click()
    await page.waitForSelector('[data-testid=rms-form-page] form select')
    await page.waitForSelector('[data-testid=open-faults-summary]')
    check('reopened draft: the list of open faults is REFRESHED (only fault 3 left)', await waitFor(async () => (await page.locator('[data-testid=open-faults-summary] [data-testid=summary-fault]').count()) === 1))
    check('the answer to the still-open fault is KEPT, the closed fault is gone without any message', await waitFor(async () => (await page.locator('[data-testid=fault-answer-waiting_part]:checked').count()) === 1 && (await page.locator('[data-testid=rms-fault-answers]').count()) === 1) && !(await h.toastText()).toLowerCase().includes('closed'))
    // submit refused by the server: the draft must survive
    srv.rmsStatus = 500
    await page.locator('[data-testid=client-absent]').check()
    await h.draw(page.locator('[data-testid=rms-form-page] canvas').first())
    await page.locator('[data-testid=rms-form-page] button[type=submit]').scrollIntoViewIfNeeded()
    await page.locator('[data-testid=rms-form-page] button[type=submit]').click()
    await sleep(1200)
    check('server error (500): form stays and the draft is NOT deleted', new URL(page.url()).pathname.includes('/rms/new/') && (await h.drafts()).length === 1)
    srv.rmsStatus = 201
    await page.locator('[data-testid=rms-form-page] button[type=submit]').click()
    check('submit succeeds: draft removed, page left', await waitFor(async () => (await h.drafts()).length === 0 && !new URL(page.url()).pathname.includes('/rms/new/'), 10000), page.url())
    const posts = srv.posts.filter((p) => p.url === '/api/rms-visits')
    const body = JSON.parse(posts.at(-1).body)
    check('request re-used the draft id as client_request_id; only the still-open fault answer is sent', body.client_request_id === id1 && JSON.stringify(body.finding_updates) === JSON.stringify([{ finding_id: 3, action: 'waiting_part' }]), JSON.stringify([body.client_request_id, body.finding_updates]))
    check('the signing step ran', srv.signs.some((s) => /rms\/70\d\/sign/.test(s)))
    mock.resetFindings()

    // ---- offline: outbox first, the draft only after the outbox accepted
    await page.goto(BASE + '/dashboard/rms/new', { waitUntil: 'networkidle' })
    await rmsLocation(page)
    await page.waitForSelector('[data-testid=rms-fault-answers]')
    await page.locator('[data-testid=rms-fault-answers]').nth(0).locator('[data-testid=fault-answer-in_progress]').check()
    await page.locator('[data-testid=rms-fault-answers]').nth(1).locator('[data-testid=fault-answer-still_present]').check()
    await waitFor(async () => (await h.drafts()).length === 1)
    const id2 = (await h.drafts())[0].id
    const postsBefore = srv.posts.filter((p) => p.url === '/api/rms-visits').length
    await h.goOffline()
    await page.locator('[data-testid=client-absent]').check()
    await h.draw(page.locator('[data-testid=rms-form-page] canvas').first())
    await page.locator('[data-testid=rms-form-page] button[type=submit]').scrollIntoViewIfNeeded()
    await page.locator('[data-testid=rms-form-page] button[type=submit]').click()
    check('offline submit: outbox entry has the draft id, draft removed afterwards (no gap, no duplicate)', await waitFor(async () => { const o = await h.outbox(); return o.length === 1 && o[0].id === id2 && (await h.drafts()).length === 0 }, 10000), JSON.stringify(await h.outbox()))
    check('left the form, nothing POSTed while offline', !new URL(page.url()).pathname.includes('/rms/') && srv.posts.filter((p) => p.url === '/api/rms-visits').length === postsBefore)
    await h.goOnline()
    await ctx.close()
  }

  // =============================== 3. intervention page: photo + signature + resolve ticks, restore, scoping, retention
  {
    const { ctx, page, shot, overflow, srv } = await newSession()
    const h = helpers(page)
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    await page.click('[data-testid=today-new-intervention]')
    await page.waitForSelector('[data-testid=intervention-form-page]')
    check('"New intervention" opens a PAGE at /dashboard/interventions/new', new URL(page.url()).pathname === '/dashboard/interventions/new' && (await page.locator('[role=dialog]').count()) === 0)
    await overflow('intervention page')
    await page.fill('#int-location', 'Lokacija 2')
    await page.locator('li', { hasText: 'Lokacija 2' }).first().click().catch(() => {})
    await page.locator('#int-location').blur()
    await page.waitForSelector('[data-testid=resolve-faults]')
    await page.locator('[data-testid=resolve-faults]').first().locator('input[type=checkbox]').check()
    await page.fill('#int-notes', 'Intervention draft text')
    await page.setInputFiles('[data-testid=photo-input-gallery]', { name: 'p.png', mimeType: 'image/png', buffer: PNG_BUF })
    await page.waitForSelector('[data-testid=photo-list] [data-status=ready]', { timeout: 10000 })
    await h.draw(page.locator('[data-testid=intervention-form-page] canvas').first())
    await page.locator('[data-testid=client-absent]').check()
    check('intervention draft stored with the photo (as Blob) and the signature', await waitFor(async () => { const x = (await h.drafts())[0]; return x && x.kind === 'intervention' && x.photos === 1 && x.photoBytes > 50 && x.techSig > 200 }, 6000), JSON.stringify((await h.drafts())[0] && { p: (await h.drafts())[0].photos, b: (await h.drafts())[0].photoBytes }))
    const idI = (await h.drafts())[0].id
    check('URL is /dashboard/interventions/new/<id>', new URL(page.url()).pathname === `/dashboard/interventions/new/${idI}`)
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=photo-list] li', { timeout: 10000 })
    check('reload restores text, the photo (ready, with thumbnail), the ticked fault and the signature', (await page.inputValue('#int-notes')) === 'Intervention draft text' && (await page.locator('[data-testid=photo-list] li').count()) === 1 && (await page.locator('[data-testid=photo-list] li img').count()) === 1 && await waitFor(async () => (await page.locator('[data-testid=resolve-faults]').first().locator('input[type=checkbox]:checked').count()) === 1) && await waitFor(async () => h.inked(page.locator('[data-testid=intervention-form-page] canvas').first())))
    check('"client not present" choice restored', await page.locator('[data-testid=client-absent]').isChecked())
    await shot('intervention_restored')
    await overflow('restored intervention page')
    // submit: photo is uploaded (idempotent clientRequestId), signing runs, draft deleted
    await page.locator('[data-testid=intervention-form-page] button[type=submit]').scrollIntoViewIfNeeded()
    await page.locator('[data-testid=intervention-form-page] button[type=submit]').click()
    check('submitted intervention: photo uploaded, signed, draft deleted, page left', await waitFor(async () => (await h.drafts()).length === 0 && srv.photoPosts === 1 && srv.signs.length === 1 && !new URL(page.url()).pathname.includes('/interventions/'), 12000), JSON.stringify({ photos: srv.photoPosts, signs: srv.signs, url: page.url() }))
    const ib = srv.posts.find((p) => p.url === '/api/interventions')
    check('intervention request carries the draft id as client_request_id', Boolean(ib) && ib.body.includes(idI))

    // ---- 60-day cleanup + per-user scoping
    await page.goto(BASE + '/dashboard/rms/new', { waitUntil: 'networkidle' })
    await rmsLocation(page)
    await page.fill('#rms-notes', 'Scoped draft')
    await waitFor(async () => (await h.drafts()).length === 1)
    const base = (await h.drafts())[0]
    const full = await page.evaluate(() => new Promise((resolve) => { const o = indexedDB.open('liftelo-drafts'); o.onsuccess = () => { const q = o.result.transaction('drafts').objectStore('drafts').getAll(); q.onsuccess = () => resolve(q.result[0]) } }))
    await h.putRaw({ ...full, key: `rms:${base.userId}:${base.companyId ?? 0}:old-61`, id: 'old-61', title: 'Old 61 days', updatedAt: Date.now() - 61 * DAY })
    await h.putRaw({ ...full, key: `rms:${base.userId}:${base.companyId ?? 0}:old-59`, id: 'old-59', title: 'Old 59 days', updatedAt: Date.now() - 59 * DAY })
    await h.putRaw({ ...full, key: `rms:999:0:other-user-old`, id: 'other-user-old', userId: 999, companyId: null, title: 'Other user old', updatedAt: Date.now() - 90 * DAY })
    await h.putRaw({ ...full, key: `rms:999:0:other-user-new`, id: 'other-user-new', userId: 999, companyId: null, title: 'Other user new', updatedAt: Date.now() })
    check('four extra rows written (setup)', (await h.drafts()).length === 5)
    await page.goto(BASE + '/dashboard/home', { waitUntil: 'networkidle' })
    check('app load deletes drafts older than 60 days (any account), keeps 59 days and fresh ones', await waitFor(async () => { const k = (await h.drafts()).map((x) => x.id); return !k.includes('old-61') && !k.includes('other-user-old') && k.includes('old-59') && k.includes('other-user-new') && k.includes(base.id) }), JSON.stringify((await h.drafts()).map((x) => x.id)))
    await page.goto(BASE + '/dashboard/drafts', { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=draft-card]')
    const titles = await page.locator('[data-testid=draft-title]').allInnerTexts()
    check('Drafts list shows only MY drafts (2: current + 59 days), newest first, never the other user\'s', titles.length === 2 && titles[0] === 'Lokacija 2' && titles[1] === 'Old 59 days', JSON.stringify(titles))
    // another account on the same phone
    mock.setUserId(2)
    await page.reload({ waitUntil: 'networkidle' })
    check('another user on the same device sees NO drafts', await waitFor(async () => (await page.locator('[data-testid=draft-card]').count()) === 0 && (await page.locator('[data-testid=drafts-empty]').count()) === 1))
    check('their draft rows are still on the device (not deleted by the account switch)', (await h.drafts()).some((x) => x.id === base.id))
    await page.goto(BASE + `/dashboard/rms/new/${base.id}`, { waitUntil: 'networkidle' })
    check('opening another user\'s draft link does not leak it (not found -> back to the list)', await waitFor(async () => new URL(page.url()).pathname === '/dashboard/drafts') && (await page.locator('[data-testid=draft-card]').count()) === 0)
    mock.setUserId(1)
    await page.reload({ waitUntil: 'networkidle' })
    check('back as the first user: drafts are there again', await waitFor(async () => (await page.locator('[data-testid=draft-card]').count()) === 2))
    await ctx.close()
  }

  // =============================== 4. entry points with presets, back button
  {
    const { ctx, page, shot } = await newSession()
    const h = helpers(page)
    await page.goto(BASE + '/dashboard/locations/1', { waitUntil: 'networkidle' })
    await page.click('[data-testid=action-new-rms]')
    await page.waitForSelector('[data-testid=rms-form-page]')
    check('location profile: New RMS -> /dashboard/rms/new?location=1 with the location preselected', new URL(page.url()).search === '?location=1' && await waitFor(async () => (await page.inputValue('#rms-address')) !== ''))
    await page.goBack()
    check('browser back returns to the location profile', new URL(page.url()).pathname === '/dashboard/locations/1')
    // deep link with elevator preset (what the QR landing / scanner navigates to)
    await page.goto(BASE + '/dashboard/rms/new?location=1&elevator=11', { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=rms-form-page] form select')
    check('QR preset: only the scanned elevator in the list, the others can be added', await waitFor(async () => (await page.locator('[data-testid=rms-form-page] input[name$=".comment"]').count()) === 1))
    await shot('rms_preset')
    await page.goto(BASE + '/dashboard/interventions/new?location=1&elevator=11', { waitUntil: 'networkidle' })
    check('intervention deep link keeps the preset too', await waitFor(async () => (await page.inputValue('#int-location')) !== '' && (await page.locator('[data-testid=intervention-form-page] input[name$=".comment"]').count()) === 1))
    check('presets alone create no draft', (await h.drafts()).length === 0)
    await ctx.close()
  }

  // =============================== 5. storage problems never break the form
  {
    const { ctx, page } = await newSession({ noIdb: true })
    await page.goto(BASE + '/dashboard/rms/new', { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid=rms-form-page]')
    check('no IndexedDB: small non-blocking hint "not saved on this device"', await waitFor(async () => (await page.locator('[data-testid=draft-status]').getAttribute('data-state')) === 'unavailable') && (await page.locator('[data-testid=draft-status]').innerText()).includes(DR.status.unavailable.slice(0, 25)))
    await rmsLocation(page)
    await page.fill('#rms-notes', 'still works')
    check('the form keeps working without storage', (await page.inputValue('#rms-notes')) === 'still works' && (await page.locator('[role=dialog]').count()) === 0)
    await page.goto(BASE + '/dashboard/drafts', { waitUntil: 'networkidle' })
    check('Drafts page explains that drafts are unavailable', (await page.locator('[data-testid=drafts-unavailable]').count()) === 1)
    await ctx.close()
  }
  {
    const { ctx, page } = await newSession({ quota: true })
    const h = helpers(page)
    await page.goto(BASE + '/dashboard/interventions/new', { waitUntil: 'networkidle' })
    await page.fill('#int-notes', 'quota text')
    await page.setInputFiles('[data-testid=photo-input-gallery]', { name: 'p.png', mimeType: 'image/png', buffer: PNG_BUF })
    await page.waitForSelector('[data-testid=photo-list] [data-status=ready]', { timeout: 10000 })
    check('quota exceeded with photos: draft kept WITHOUT the photos and the user is told', await waitFor(async () => { const x = (await h.drafts())[0]; return x && x.photos === 0 && x.photosDropped && x.data.values.notes === 'quota text' }, 6000) && (await page.locator('[data-testid=draft-status]').getAttribute('data-state')) === 'photosDropped' && (await page.locator('[data-testid=draft-status]').innerText()).includes(DR.status.photosDropped.slice(0, 25)))
    check('the photo is still in the form (nothing lost on screen)', (await page.locator('[data-testid=photo-list] li').count()) === 1)
    await ctx.close()
  }

  await browser.close()
  console.log(`\n${passes} passed, ${failures} failed`)
  process.exit(failures ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
