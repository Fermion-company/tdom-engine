# Reassess the new viewer's actual painted rows against the same independently
# typeset full-source documents. No TeX process. Assert identical input text,
# glyph paths, origin and revision for all retained edits.
from judge import *
os.chdir(R)
old='a4'
new=sys.argv[1]
for src in sorted((P/old).glob('*/patches.jsonl')):
 b=src.parent.name
 dest=P/new/b
 target=dest/'patches.jsonl'
 if b.startswith('f'):
  dest.mkdir(exist_ok=True)
  for k in ['patches.jsonl','truth.json','counts.json','setup.json']:
   shutil.copyfile(src.parent/k,dest/k)
  assert not any(r.get('delta') for r in map(json.loads,open(target)))
  continue
 spec=json.load(open(P/(b+'.cases.json')))
 raw=(Path(spec['base'])/'main.tex').read_text()
 assert sha256(raw.encode()).hexdigest()==spec['sha256']
 before={c['key']:c for c in map(json.loads,open(src))}
 truth={c['key']:c for c in json.load(open(src.parent/'truth.json'))}
 rebuilt=[]
 for r in map(json.loads,open(target)):
  k=r['key']
  prev=before.pop(k)
  if not prev.get('delta'):
   assert r==prev,(k,prev['reason'],r['reason'])
   if k in truth:rebuilt.append(truth[k])
   continue
  if r['reason']!='paint':
   assert r['reason']=='tailInk',r['reason']
   continue
  for field in prev:
   if field not in ['mask','clip','bottom']:
    assert prev[field]==r[field],(k,field)
  v=truth[k]
  folder=src.parent/'full'/v['run']
  lines=raw.split('\n')
  t=lines[r['num']-1]
  expected=t[:r['pos']]+r['ins']+t[r['pos']+r['drop']:]
  assert (folder/'main.tex').read_text().split('\n')[r['num']-1]==expected
  c=checkpdf(b,spec,raw,[r],folder)[0]
  assert c['paragraphOk'] and c['edge']==0 and c['cut']==0,(k,c)
  assert abs(float(r['mask']['y'])+float(r['mask']['height'])-r['bottom'])<.001
  assert c['prefixSame'] or v.get('single')
  c.update(single=v.get('single',False))
  rebuilt.append(c)
 assert not before
 (dest/'truth.json').write_text(json.dumps(rebuilt,ensure_ascii=False,indent=1))
 print(b,len(rebuilt),'tail ok',sum(r['tailOk']for r in rebuilt),'wrong',sum(not r['paragraphOk']for r in rebuilt))
