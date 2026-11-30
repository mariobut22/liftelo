/* Full-page screenshots of the site for review (dev-only). Also reports requests, console errors, overflow and image weight.
 *   cd website && python3 -m http.server 8765 &
 *   cd website/tools && NODE_PATH=$(npm root -g) node site-shots.cjs <outDir> [BASE=http://localhost:8765]
 */
const { chromium } = require('playwright')
const fs = require('fs')
const out = process.argv[2]
const BASE = process.argv[3] || 'http://localhost:8765'
fs.mkdirSync(out, { recursive: true })
;(async () => {
  const b = await chromium.launch()
  for (const lang of ['hr', 'en']) for (const w of [390, 1440]) {
    const ctx = await b.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: 1, isMobile: w < 900, hasTouch: w < 900 })
    const p = await ctx.newPage()
    const reqs = []; let bytes = 0; const errs = []
    p.on('request', (r) => reqs.push(r.url()))
    p.on('response', async (r) => { try { bytes += (await r.body()).length } catch (e) { /* ignore */ } })
    p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()) })
    p.on('pageerror', (e) => errs.push(String(e)))
    await p.goto(`${BASE}/?lang=${lang}`, { waitUntil: 'networkidle' })
    const initialBytes = bytes
    const ext = reqs.filter((u) => !u.startsWith(BASE))
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    // scroll to trigger lazy images
    await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)) } window.scrollTo(0, 0) })
    await p.evaluate(() => document.querySelectorAll('.rv').forEach((e) => e.classList.add('in')))
    await p.addStyleTag({ content: '.hdr{position:relative!important}' })
    await p.waitForTimeout(900)
    const meta = await p.evaluate(() => ({ lang: document.documentElement.lang, title: document.title }))
    await p.screenshot({ path: `${out}/site-${lang}-${w}.png`, fullPage: true })
    console.log(lang, w, 'initialKB', Math.round(initialBytes / 1024), 'totalKB', Math.round(bytes / 1024), 'external', ext.length, 'overflow', overflow, 'errors', errs.length, JSON.stringify(meta), errs.slice(0, 3))
    await ctx.close()
  }
  await b.close()
})()
