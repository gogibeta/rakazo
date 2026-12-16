#!/usr/bin/env python3
"""Regenerate infra/compose/SHA256SUMS and the SHA256SUMS_SHA256 pin in
install-images.sh from the current working-tree compose files.
Strips merge-conflict markers from both files first."""
import hashlib, pathlib, re

d = pathlib.Path('infra/compose')

def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

inst = d / 'install-images.sh'
t = inst.read_text()
# Collapse a pin conflict to a single placeholder line.
t = re.sub(
    r'<<<<<<< [^\n]*\nreadonly SHA256SUMS_SHA256="[a-f0-9]{64}"\n=======\nreadonly SHA256SUMS_SHA256="[a-f0-9]{64}"\n>>>>>>> [^\n]*\n',
    'readonly SHA256SUMS_SHA256="0"\n', t)

man = d / 'SHA256SUMS'
lines, seen = [], set()
for line in man.read_text().splitlines():
    if not line.strip() or line.startswith(('<<<<<<<', '=======', '>>>>>>>')):
        continue
    digest, name = line.split(maxsplit=1)
    name = name.lstrip('*')
    if name in seen:
        continue
    seen.add(name)
    p = d / name
    if p.exists():
        digest = sha(p)
    lines.append(f"{digest}  {name}")
man.write_text("\n".join(lines) + "\n")

new = sha(man)
t = re.sub(r'^(readonly SHA256SUMS_SHA256=")[^"]*(")$', r'\g<1>' + new + r'\g<2>', t, flags=re.M)
inst.write_text(t)
print('pin', new)
