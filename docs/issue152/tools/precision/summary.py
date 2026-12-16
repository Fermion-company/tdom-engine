from pathlib import Path
import json,collections,sys
P=Path(__file__).resolve().parent
def show(d):
 if not (d/'truth.json').exists():return
 a={c['key']:c for c in map(json.loads,open(d/'patches.jsonl'))}
 t=json.load(open(d/'truth.json'))
 print(d.name,len(t),collections.Counter((x['action'],x.get('problem','same' if x.get('tailOk') else 'tail')) for x in t))
 print('tail',collections.Counter((x['action'],x.get('breakChange'),x.get('edge',0)>0) for x in t if x['paragraphOk'] and not x.get('tailOk')))
 for x in t:
  if not x['paragraphOk']:
   c=a[x['key']]
   print(x['key'],x['page'],x.get('problem'),round(c['first'],3),round(x.get('dx',0),3),round(x.get('dy',0),3),x.get('trueRows',[])[:1],x.get('single'))
for name in sys.argv[1:]:show(P/name)
