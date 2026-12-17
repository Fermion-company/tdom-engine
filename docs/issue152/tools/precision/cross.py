import json,sys
from pathlib import Path
P=Path(__file__).parent
a,b=sys.argv[1:]
for p in sorted((P/b).glob('*/counts.json')):
 d=p.parent.name
 base,now=[{e['key']:e for e in map(json.loads,open(P/s/d/'patches.jsonl'))} for s in (a,b)]
 t=json.load(open(P/a/d/'truth.json'))
 assert len(base)==len(now)
 assert all(base[k]==c for k,c in now.items() if c['reason']=='paint'),d
 print(d,sum(c['reason']=='paint' for c in now.values()),[(c['key'],now[c['key']]['reason']) for c in t if not c['paragraphOk']])
