"""Build a deterministic student ZIP from the compiled public tree."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import hashlib
import json
import sys
import re
import subprocess

root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text())['version']
if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
    raise ValueError('Require a release version')
if len(sys.argv) != 2:
    raise SystemExit('Usage: python3 scripts/release.py OUTPUT_DIRECTORY')
out = Path(sys.argv[1]).resolve()
out.mkdir(exist_ok=True, parents=True)
prefix = f'blackboard-mcp-community-{version}'
tracked = set(subprocess.check_output(['git','ls-files','-z'],cwd=root).decode().split('\0'))
paths = {'LICENSE','README.md','package.json','pnpm-lock.yaml','setup.mjs'}
if not paths <= tracked:
    raise ValueError('Incomplete release inputs')
paths.update(p for p in tracked if p.startswith('guide/') and p.endswith('.md'))
for path in tracked:
    if path.startswith('src/') and path.endswith('.ts') and not path.endswith('.d.ts'):
        paths.update('dist/'+path[4:-3]+suffix for suffix in ['.js','.d.ts','.js.map','.d.ts.map'])
archive = out / (prefix+'.zip')
with ZipFile(archive, 'w') as dest:
    for path in sorted(paths):
        entry = root / path
        if not entry.is_file() or entry.resolve()!=entry or not entry.is_relative_to(root):
            raise ValueError('Missing or indirect file '+path)
        data = entry.read_bytes()
        if re.search(rb'/home/[a-z][\w.-]+/|/Users/[\w.-]+/|https?://[^/\s:@]+:[^/\s@]+@|BEGIN PRIVATE KEY|github_pat_[A-Za-z0-9_]{30,}', data):
            raise ValueError('Review release content in '+path)
        meta = ZipInfo(prefix+'/'+path, date_time=(2026,1,1,0,0,0))
        meta.create_system = 3
        meta.external_attr = (0o100755 if path=='dist/cli.js' else 0o100644) << 16
        dest.writestr(meta, data, compress_type=ZIP_DEFLATED, compresslevel=9)
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
(out/'SHA256SUMS').write_text(f'{digest}  {archive.name}\n')
print(archive.name, len(paths), digest)
