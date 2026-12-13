"""Writes THIRD-PARTY-NOTICES.txt: every library built into comms, with its license and the
license texts from its own source. Run after changing dependencies:
    python scripts/make-notices.py   (needs cargo on PATH)
"""
import hashlib, json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
meta = json.loads(subprocess.run(['cargo', 'metadata', '--format-version', '1', '--manifest-path', os.path.join(ROOT, 'Cargo.toml')],
                                 capture_output=True, check=True).stdout)
nodes = {n['id']: n for n in meta['resolve']['nodes']}
want, todo = set(), [meta['resolve']['root']]
while todo:  # what the app is built from (not test-only crates)
    i = todo.pop()
    if i in want: continue
    want.add(i)
    for d in nodes[i]['deps']:
        if any(k['kind'] in (None, 'normal', 'build') for k in d['dep_kinds']): todo.append(d['pkg'])
pkgs = sorted((p for p in meta['packages'] if p['id'] in want and p['name'] != 'comms'), key=lambda p: (p['name'], p['version']))

def texts(p):
    d = os.path.dirname(p['manifest_path'])
    out = []
    for f in sorted(os.listdir(d)):
        u = f.upper()
        if u.startswith(('LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'UNLICENSE', 'COPYRIGHT')) and os.path.isfile(os.path.join(d, f)):
            out.append((f, open(os.path.join(d, f), encoding='utf-8', errors='replace').read().strip()))
    if p.get('license_file') and not out:
        f = os.path.join(d, p['license_file'])
        if os.path.isfile(f): out.append((os.path.basename(f), open(f, encoding='utf-8', errors='replace').read().strip()))
    return out

# a few things that aren't Rust crates
EXTRA = [
    ('whisper.cpp / ggml (inside whisper-rs-sys)', 'MIT', 'https://github.com/ggml-org/whisper.cpp', 'Copyright (c) 2023-2024 The ggml authors'),
    ('Whisper speech model "base" (downloaded when voice typing or captions are first used)', 'MIT', 'https://github.com/openai/whisper', 'Copyright (c) 2022 OpenAI'),
    ('SQLite (inside libsqlite3-sys)', 'Public domain', 'https://sqlite.org/copyright.html', 'The SQLite authors dedicate SQLite to the public domain'),
    ('Android app: AndroidX core, activity, webkit and lifecycle', 'Apache-2.0', 'https://developer.android.com/jetpack/androidx', 'Copyright The Android Open Source Project'),
    ('Android app: Kotlin and kotlinx.coroutines', 'Apache-2.0', 'https://github.com/JetBrains/kotlin', 'Copyright JetBrains s.r.o. and Kotlin Programming Language contributors'),
]

lines = ['comms: parts made by others', '=' * 28, '',
         'comms is built with the free and open-source parts listed below. Each keeps its own license,',
         'shown here. comms\' own license (LICENSE.txt) covers comms itself, not these parts: you may use',
         'each of them on the terms of its own license. Where a part is under the MPL-2.0, its source code',
         'is at the address shown with it.', '']
lines += ['-' * 72, 'Other parts', '-' * 72]
for name, lic, url, who in EXTRA:
    lines += [f'{name}', f'  License: {lic}', f'  {who}', f'  {url}', '']
lines += ['-' * 72, f'Rust libraries ({len(pkgs)})', '-' * 72]
seen = {}
body = []
for p in pkgs:
    lines.append(f"{p['name']} {p['version']}  ({p['license'] or 'see its license file'})  {p.get('repository') or ''}".rstrip())
    if p.get('authors'): lines.append('    by ' + ', '.join(a.split(' <')[0] for a in p['authors']))
    if not texts(p):
        body.append(f"\n## {p['name']} {p['version']}\n(no license file in its download: it is under {p['license']}, whose standard text is given in full elsewhere in this file; by {', '.join(a.split(' <')[0] for a in p.get('authors') or ['its authors'])})")
    for f, t in texts(p):
        h = hashlib.sha1(t.encode()).hexdigest()
        if h in seen:
            body.append(f"\n## {p['name']} {p['version']}: {f}\n(the same text as {seen[h]})")
        else:
            seen[h] = f"{p['name']} {p['version']} {f}"
            body.append(f"\n## {p['name']} {p['version']}: {f}\n\n{t}")
lines += ['', '-' * 72, 'License texts', '-' * 72, '',
          'The Apache License 2.0 text below also applies to the Android parts listed above.']
out = '\n'.join(lines) + '\n' + '\n'.join(body) + '\n'
open(os.path.join(ROOT, 'THIRD-PARTY-NOTICES.txt'), 'w', encoding='utf-8', newline='\n').write(out)
print(f'{len(pkgs)} libraries, {len(seen)} different license texts, {len(out) // 1024} KB')
