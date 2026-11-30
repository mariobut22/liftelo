#!/usr/bin/env python3
"""PNG screenshots (screenshots.cjs) -> WebP for the site.
usage: optimize-images.py <rawDir> <outDir>

Adds breathing room: each shot is extended sideways (and a little at the top) by replicating the edge pixels row by row,
so page backgrounds simply continue and no UI text touches the device frame. Phone: +12 css px per side, +8 css px on top;
desktop: +16 css px per side. Then resizes (phone 560 px wide, desktop 1600 px wide) and saves WebP q80."""
import sys, os
import numpy as np
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
total = 0
for f in sorted(os.listdir(src)):
    if not f.endswith('.png'):
        continue
    im = Image.open(os.path.join(src, f)).convert('RGB')
    phone = '-phone-' in f
    side = 24 if phone else 32   # device pixels at 2x
    top = 16 if phone else 0
    a = np.asarray(im)
    a = np.pad(a, ((top, 0), (side, side), (0, 0)), mode='edge')
    im = Image.fromarray(a)
    w = 560 if phone else 1600
    im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
    out = os.path.join(dst, f[:-4] + '.webp')
    im.save(out, 'WEBP', quality=80, method=6)
    total += os.path.getsize(out)
    print(f, im.size, os.path.getsize(out) // 1024, 'KB')
print('total', total // 1024, 'KB')
