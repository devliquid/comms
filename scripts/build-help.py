"""Builds ui/help.json, the "How to use comms" chapters of every space's wiki, from the manual
(docs/manual/manual.html and its pictures). Pictures are made smaller (WebP) and put inside the
file, so the help works without the internet and on phones.
Usage: python scripts/build-help.py"""
import base64, io, json, os, re, sys
from PIL import Image

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
man = os.path.join(root, 'docs', 'manual')
html = open(os.path.join(man, 'manual.html'), encoding='utf8').read()
cache = {}

def picture(src):
    if src not in cache:
        im = Image.open(os.path.join(man, src))
        im = im.convert('RGBA') if im.mode in ('P', 'LA', 'RGBA') else im.convert('RGB')
        if im.width > 960:
            im = im.resize((960, round(im.height * 960 / im.width)), Image.LANCZOS)
        b = io.BytesIO(); im.save(b, 'WEBP', quality=70, method=6)
        cache[src] = 'data:image/webp;base64,' + base64.b64encode(b.getvalue()).decode()
    return cache[src]

chapters = []
for sid, body in re.findall(r'<section id="([\w-]+)">(.*?)</section>', html, re.S):
    m = re.search(r'<h2>(?:\d+\.\s*)?(.*?)</h2>', body, re.S)
    if not m:
        continue
    title = re.sub(r'<[^>]+>', '', m.group(1)).strip()
    body = body.replace(m.group(0), '', 1)
    body = re.sub(r'src="(img/[^"]+)"', lambda x: f'src="{picture(x.group(1))}" loading="lazy"', body)
    # links to other chapters open them in the wiki
    body = re.sub(r'<a href="#([\w-]+)">', r'<a data-act="wiki-page" data-slug="help:\1">', body)
    chapters.append({'id': sid, 'title': title, 'html': body.strip()})

out = os.path.join(root, 'ui', 'help.json')
open(out, 'w', encoding='utf8', newline='\n').write(json.dumps(chapters, ensure_ascii=False, separators=(',', ':')))
print(f'{out}: {len(chapters)} chapters, {len(cache)} pictures, {os.path.getsize(out) / 1e6:.1f} MB')
