/* SIGNATURE PAD SURVIVES WINDOW RESIZE (Playwright + mock.cjs). react-signature-canvas cleared the pad on every window "resize"; mobile
 * browsers fire it when the toolbar collapses, the keyboard opens or the page scrolls, so a signature vanished right after being drawn.
 *   cd frontend && npx vite --port 5199 --strictPort &
 *   NODE_PATH=$(npm root -g) node scripts/mobile-check/signature-resize-check.cjs   (exit 1 on failure) */
const { chromium, devices } = require('playwright')
const mock = require('./mock.cjs')
const BASE = process.env.BASE || 'http://localhost:5199'
let failures = 0
const check = (name, ok, extra = '') => { if (!ok) failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`) }
;(async()=>{
  const b=await chromium.launch(); mock.setAuthed(true); mock.setLanguage('hr'); mock.setUserId(1); mock.resetFindings()
  const ctx=await b.newContext({viewport:{width:375,height:812},deviceScaleFactor:3,isMobile:true,hasTouch:true,userAgent:devices['iPhone 13'].userAgent})
  await ctx.addInitScript(()=>localStorage.setItem('liftelo_language','hr'))
  await ctx.route('**/api/**',(r)=>mock.handle(r,'technician'))
  const page=await ctx.newPage()
  await page.goto(BASE + '/dashboard/rms/new',{waitUntil:'networkidle'})
  const c=page.locator('canvas').first()
  const inked=()=>c.evaluate(x=>{const d=x.getContext('2d').getImageData(0,0,x.width,x.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i+3]>0&&d[i]<200)n++;return n})
  await c.scrollIntoViewIfNeeded(); const bb=await c.boundingBox()
  await page.mouse.move(bb.x+20,bb.y+20);await page.mouse.down();await page.mouse.move(bb.x+bb.width/2,bb.y+bb.height/2,{steps:6});await page.mouse.move(bb.x+bb.width-20,bb.y+30,{steps:6});await page.mouse.up()
  const drawn = await inked(); check('stroke drawn', drawn > 0, String(drawn))
  await page.evaluate(()=>window.dispatchEvent(new Event('resize'))); await new Promise(r=>setTimeout(r,300))
  check('plain window resize event keeps the signature (toolbar / keyboard)', (await inked()) === drawn)
  await page.setViewportSize({width:375,height:500}); await new Promise(r=>setTimeout(r,300))
  check('height-only resize (keyboard) keeps the signature', (await inked()) === drawn)
  await page.setViewportSize({width:600,height:500}); await new Promise(r=>setTimeout(r,500))
  check('width change (rotation) keeps the drawing', (await inked()) > 0)
  await b.close(); console.log(failures ? failures + ' failed' : 'all passed'); process.exit(failures ? 1 : 0)})()
