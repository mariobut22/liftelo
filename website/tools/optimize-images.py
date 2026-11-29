#!/usr/bin/env python3
"""PNG screenshots (screenshots.cjs) -> WebP for the site.
usage: optimize-images.py <rawDir> <outDir>   (phone 585 px wide, desktop 1600 px wide, quality 80)"""
import sys, os
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
total = 0
for f in sorted(os.listdir(src)):
    if not f.endswith('.png'):
        continue
    im = Image.open(os.path.join(src, f)).convert('RGB')
    w = 585 if '-phone-' in f else 1600
    im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
    out = os.path.join(dst, f[:-4] + '.webp')
    im.save(out, 'WEBP', quality=80, method=6)
    total += os.path.getsize(out)
    print(f, im.size, os.path.getsize(out) // 1024, 'KB')
print('total', total // 1024, 'KB')
