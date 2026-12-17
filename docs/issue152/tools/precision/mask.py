from judge import *
series=sys.argv[1]
seen=Counter();risks=[]
for d in sorted((P/series).iterdir()):
 if not d.is_dir():continue
 spec=json.load(open(P/(d.name+'.cases.json')))
 oldpdf=Path(spec['base'])/'main.pdf'
 cases=[c for c in map(json.loads,open(d/'patches.jsonl')) if c['reason']=='paint']
 if not cases:continue
 trusted=json.load(open(d/'truth.json'))
 assert len(trusted)==len(cases)
 for c in cases:
  # Control-point bounds are wider than or equal to the true ink.
  x,y,w,h=[float(c['mask'][k]) for k in ['x','y','width','height']]
  bottom=y+c['height']
  needs=len(c['oldText'])
  for path,gx,gy,l,t,r,b in glyphs(oldpdf,c['page']):
   if y<=gy<=bottom:
     needs-=1;seen['masked']+=1
     if min(l-x,t-y,x+w-r,y+h-b)<-.01:risks.append((c['key'],'overhang',l-x,t-y,x+w-r,y+h-b))
   elif gy<y and b>y+.01 and r>x and l<x+w:risks.append((c['key'],'prior',b-y))
   elif gy>bottom and t<bottom-.01 and r>x and l<x+w:risks.append((c['key'],'next',t-bottom))
  assert needs==0
  seen['paragraphs']+=1
  seen['glyphs']+=len(c['glyphs'])
print(seen,len(risks))
for k in risks:print(k)
