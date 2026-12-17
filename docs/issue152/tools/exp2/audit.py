import json,collections,glob,statistics
from pathlib import Path
D=Path(__file__).resolve().parent
def check(path):
 a=json.loads(path.read_text())
 assert a.get('valid') and a['rc']==0 and a['sleep']==[] and not a.get('change')
 assert a['load1']<8 and a['peak']<=30
 for p in ('before','after'):
  assert a[p]['low']==0 and (a[p]['power']=='AC Power' or a[p]['pct']>=30)
 assert all(a['before'][k]==a['after'][k] for k in ('lid','power'))
 return dict(id=path.stem,load=a['load1'],power=a['before']['power'],lid=a['before']['lid'],pct=a['before']['pct'],peak=a['peak'])
allchecks=[]
for f in sorted((D.parent/'guard').glob('exp2-*.json')):
 if any(x in f.name for x in ['clockcheck-1797426105668019000','recheck-1797426189370298000','recapture-1797426054317903000','recheck-1797426158520182000','save-1797424630273','save-1797424666568','dry-1797425143002']):continue
 r=check(f)
 if 'app-' in f.name:
  lines=f.with_suffix('.log').read_text().splitlines()
  fps=[json.loads(l[11:]) for l in lines if l.startswith('frame-rate ')]
  assert len(fps)>=2 and all(s['ok'] and s['first']>=50 and s['second']>=50 for q in fps for s in q.values()),fps
  e=[json.loads(l) for l in lines if l.startswith('{')]
  first=next(a for a in e if a['kind']=='surface' and a.get('shown') and a.get('seq') and not a.get('pending'))
  live=next(a for a in e if a['kind']=='live')
  assert not live.get('seq') and live['live']=='active'
  assert e[-1]['kind']=='final' and e[-1]['canonical']==e[-1]['rev'] and not e[-1]['busy']
  r.update(first=first['ms'],live=live['ms'],final=e[-1]['ms'],minfps=min(min(s['first'],s['second']) for q in fps for s in q.values()))
 allchecks.append(r)
for n in ['b196','b128']:
 d=D/n
 m=json.loads((d/'validation.json').read_text())
 assert all(v['old']==v['now'] and v['miss']==v['extra']==0 for v in m)
 a=[json.loads(l) for l in open(d/'verified.jsonl') if json.loads(l)['action']!='demo']
 assert len(a)==1200//2 and len(set(j['i']for j in a))==100
 assert all(len({j['i'] for j in a if j['action']==k})==100 for k in ['insert','digit','grow','shrink','bold','math'])
 checked={q['key']:q for q in json.load(open(d/'verdict.json'))}
 assert set(checked)=={j['key'] for j in a if j['reason']=='paint'}
 assert all(q['paragraphOk'] and q['prefixSame'] and max(q['dx'],q['dy'])<=.49 for q in checked.values())
 print(n,len(checked),sum(not v['tailOk']for v in checked.values()))
print(len(allchecks),'valid trials')
(D/'audit.json').write_text(json.dumps(allchecks,indent=2))
for n in ('196','128'):
 x,y=[D/(p+n)for p in ['b','c']]
 for f in x.glob('save*.delta'):
  assert f.read_bytes()==(y/f.name).read_bytes()
 old,new=[json.load(open(d/'wire.json'))for d in (x,y)]
 assert old.keys()==new.keys() and all(old[i][k]==new[i][k] for k in ['source','job','pre']for i in old)
 assert all(a['miss']==a['extra']==0 and a['now']==a['old'] for a in json.load(open(y/'validation.json')))
 def projected(d):
  return {row['key']:tuple(row.get(k)for k in ['reason','glyphs','mask','delta','bottom'])for row in map(json.loads,open(d/'verified.jsonl'))}
 assert projected(x)==projected(y)
 points=[json.load(open(f))['total'] for f in y.glob('save*.json')]
 print(n,'repeat',len(points),sum(points),statistics.median(points),max(points))
