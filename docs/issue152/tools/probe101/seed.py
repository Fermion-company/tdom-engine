from pathlib import Path
import os,json,hashlib,shutil
D=Path(__file__).resolve().parent
src=D.parent/'prepared/projects/b196'
doc=D/'input'
doc.mkdir(exist_ok=True)
gen=next(src.glob('.tex64/cache/live-preview/*/gen-*'))
h=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
m=json.loads((gen/'manifest.json').read_text())
assert m['inputs'][0]['sha256']==h(src/'main.tex')
for a in m['artifacts']:
    assert h(gen/a['storedName'])==a['sha256']
    if a['kind'] in ('pdf','synctex','aux'):assert h(src/a['logicalName'])==a['sha256']
for f in src.glob('main.*'):
    if f.suffix=='.log':continue
    if not (doc/f.name).exists():shutil.copyfile(f,doc/f.name)
    assert h(doc/f.name)==h(f)
    (doc/f.name).chmod(0o444)
files=[doc/f for f in ('main.pdf','main.synctex.gz','main.aux','main.toc','main.tex')]+[gen/'manifest.json',Path('/Library/TeX/texbin/luahbtex')]
for f in set(l[6:] for l in (gen/'fls.bin').read_text().splitlines() if l.startswith('INPUT ')):
    if '/scratchpad/reopen/projects/b196/' in f:
        assert (doc/Path(f).name).exists()
    else:files.append(Path(f))
out={str(p):h(p) for p in sorted(files)}
p=D/'input-hashes.json'
if p.exists():assert json.loads(p.read_text())==out
else:p.write_text(json.dumps(out,indent=1))
print('verified',len(out),m['generationId'],m['inputs'][0]['sha256'])
