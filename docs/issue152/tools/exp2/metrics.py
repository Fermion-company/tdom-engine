import json,collections,sys,glob,statistics
from pathlib import Path
D=Path(__file__).resolve().parent
out={}
for n in ['b196','b128']:
 folder=D/n
 v=json.loads((folder/'verdict.json').read_text())
 tests={c['key']:c for c in v}
 a=[json.loads(l) for l in open(folder/'verified.jsonl')]
 seen=[x for x in a if x['action']!='demo' and x['reason']=='paint']
 assert all(x['key'] in tests for x in seen)
 r=[tests[x['key']] for x in seen]
 b=[json.loads(l) for l in open(folder/'patches.jsonl')]
 for x,y in zip(a,b):
  if x['reason']=='paint':assert x['glyphs']==y['glyphs']
 save=[json.load(open(q)) for q in folder.glob('save*.json')]
 data=dict(points=len(save)-1,timeMs=sum(x['total'] for x in save),bytes=sum(x['bytes'] for x in save),paint=len(r),bad=sum(not t['paragraphOk'] for t in r),tail=sum(not t['tailOk'] for t in r),action=collections.Counter(x['action'] for x in r),withheld=collections.Counter(x['reason'] for x in a if x['reason']!='paint'),demo=[x['reason'] for x in a if x['action']=='demo'])
 out[n]=data
 print(n,data)
(D/'metrics.json').write_text(json.dumps(out,indent=2))
