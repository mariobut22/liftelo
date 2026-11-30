/* Generates website/img/og.jpg (1200x630) from website/img/hr-phone-home.webp + Inter fonts. Dev-only.
 *   cd website/tools && NODE_PATH=$(npm root -g) node og-image.cjs      (needs python3 + Pillow for the JPEG conversion step below)
 */
const { chromium } = require('playwright')
const path = require('path')
const { execFileSync } = require('child_process')
const site = path.resolve(__dirname, '..')
const html = `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Inter;font-weight:700;src:url(file://${site}/fonts/inter-700.woff2)}
@font-face{font-family:Inter;font-weight:400;src:url(file://${site}/fonts/inter-400.woff2)}
body{margin:0;width:1200px;height:630px;background:#fff;font-family:Inter;color:#0f172a;display:flex;overflow:hidden;position:relative}
.l{padding:64px 0 0 72px;width:700px}
.b{display:flex;align-items:center;gap:14px;font-weight:700;font-size:40px;letter-spacing:-.01em}
.b svg{width:56px;height:56px}
h1{font-size:84px;line-height:1.02;letter-spacing:-.03em;margin:64px 0 24px}
p{font-size:30px;color:#52525b;margin:0;max-width:600px;line-height:1.35}
.ph{position:absolute;right:90px;top:60px;width:300px;border:10px solid #18181b;border-radius:44px;overflow:hidden;box-shadow:0 30px 60px -20px rgba(24,24,27,.4)}
.ph img{display:block;width:100%}
</style><div class=l><div class=b><svg viewBox="0 0 64 64" fill="#18181b"><path d="M14 6h15v38h21v14H14z"/><rect x="36" y="10" width="16" height="20" rx="2.5"/></svg>Liftelo</div>
<h1>Servis dizala bez papira.</h1><p>Aplikacija za firme koje održavaju dizala.</p></div>
<div class=ph><img src="file://${site}/img/hr-phone-home.webp"></div>`
;(async () => {
  const b = await chromium.launch()
  const p = await b.newPage({ viewport: { width: 1200, height: 630 } })
  const tmp = require('os').tmpdir() + '/liftelo-og.html'; require('fs').writeFileSync(tmp, html); await p.goto('file://' + tmp)
  await p.waitForTimeout(500)
  await p.screenshot({ path: path.join(site, 'img', 'og.png') })
  await b.close()
  execFileSync('python3', ['-c', `from PIL import Image;im=Image.open(r'${site}/img/og.png').convert('RGB');im.save(r'${site}/img/og.jpg','JPEG',quality=88,optimize=True)`])
  require('fs').unlinkSync(path.join(site, 'img', 'og.png'))
  console.log('og.jpg written')
})()
