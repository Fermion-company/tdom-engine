from guarded import *
from hashlib import sha256
from functools import lru_cache
from collections import defaultdict, Counter
import re,gzip
from math import isclose
def rows(pdf):
 d=sp.check_output(['pdftotext','-tsv',str(pdf),'-']).decode()
 w=defaultdict(list)
 for line in d.splitlines():
    parts=line.split('\t')
    if parts[0]=='5':
       _,p,f,b,l,_,x,y,a,h,_,text=parts
       w[int(p)].append((float(x),float(y),float(a),float(h),text))
 return w
@lru_cache(maxsize=120)
def glyphs(pdf,page):
 svg=sp.check_output(['pdftocairo','-svg','-f',str(page),'-l',str(page),'-noshrink','-nocenter',str(pdf),'-']).decode()
 defs,body=svg.rsplit('</defs>',1)
 paths={}
 for k,block in re.findall(r'<(?:g|symbol) id="([^"]+)">(.*?)</(?:g|symbol)>',defs,re.S):
    pat=re.search(r'<path [^>]*?d="([^"]*)"',block)
    if not pat:continue
    d=pat[1].strip()
    # Coordinate extrema conservatively include control points.
    numbers=list(map(float,re.findall(r'-?(?:\d*\.)?\d+',d)))
    if not numbers:continue
    paths[k]=(sha256(d.encode()).hexdigest(),min(numbers[0::2]),min(numbers[1::2]),max(numbers[0::2]),max(numbers[1::2]))
 result=[]
 for k,x,y in re.findall(r'<use [^>]*?href="#([^"]+)" x="([^"]+)" y="([^"]+)"',body):
    if k in paths:
      d,a,b,c,e=paths[k];x=float(x);y=float(y)
      result.append((d,x,y,x+a,y+b,x+c,y+e))
 return result
def getframes(synctex,nums):
 data=defaultdict(list);pages=defaultdict(set)
 p=0;tag=None
 with gzip.open(synctex,'rt',errors='replace') as f:
  for s in f:
   if tag is None and s.startswith('Input:') and s.strip().endswith('main.tex'):
      tag=s.split(':')[1]
      pattern=re.compile(r'([xgk(])'+tag+r',(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::(-?\d+))?')
   if s.startswith('{') and s[1:].strip().isdigit():p=int(s[1:])
   if tag is None or s[0] not in 'xgk(':continue
   m=pattern.match(s)
   if not m:continue
   k,n,x,y,w=m.groups();n=int(n)
   if k=='(' and n in nums and w:data[n].append((p,int(y)/65781.76,int(w)))
   elif n in nums:pages[n].add(p)
 frames={}
 for n,entries in data.items():
    width=max(q[2] for q in entries)
    frames[n]=[(p,y) for p,y,w in entries if w==width]
 return frames,pages

def mapping(src,case):
 ls=src.split('\n')
 lines=case['num']
 while lines<len(ls) and ls[lines].strip() and not ls[lines].startswith('\\end{document}'):lines+=1
 return lines+1
def taildiff(old,final,case,end):
 x,y,w,h=map(float,(case['mask'][k] for k in ['x','y','width','height']))
 limit=case['bottom']
 start=y+case['height']
 clip=case.get('clip')
 delta=case['shift']
 assert abs(delta-case['delta'])<.001
 if clip:
   cx,cy,cw,ch=map(float,(clip[k] for k in ['x','y','width','height']))
   assert abs(cx-x)<.0001 and abs(cy-(start+delta))<.0001 and abs(cw-w)<.0001 and abs(cy+ch-(limit+min(0,delta)))<.0001
   assert [float(q) for q in clip['viewBox'].split()]==[cx,cy,cw,ch]
 adjusted=[];cut=0;clipped=0
 for d,gx,gy,l,t,r,b in old:
    if gy<start:continue
    if delta and gy<=limit and r>x and l<x+w:
      if gy+delta>limit:cut+=1;continue
      if b+delta>limit+.01 or t<start-.01 or l<x-.1 or r>x+w+.1:clipped+=1
      gy+=delta
    adjusted.append((d,gx,gy))
 truth=[g[:3] for g in final if g[2]>=end]
 # Each PDF emits glyphs in reading order; do not pair repeated characters by nearest distance.
 same=len(adjusted)==len(truth)
 missed=sum(a[0]!=b[0] or abs(a[1]-b[1])>.49 or abs(a[2]-b[2])>.49 for a,b in zip(adjusted,truth))+abs(len(adjusted)-len(truth))
 oldchars=[g[0] for g in old if g[2]>=start and g[2]<limit]
 newchars=[g[0] for g in truth if g[2]<limit]
 return dict(tailOk=not missed and not clipped,tailGlyphs=len(adjusted),truthGlyphs=len(truth),tailDifferent=missed,cut=cut,edge=clipped,breakChange=oldchars!=newchars)
def checkpdf(name,spec,src,batch,folder):
 pdf=folder/'main.pdf';oldpdf=Path(spec['base'])/'main.pdf'
 words=rows(pdf)
 nums={n for c in batch for n in (c['num'],mapping(src,c))}
 trace,pages=getframes(folder/'main.synctex.gz',nums)
 result=[]
 for c in batch:
    pg=c['page']; ink=c['glyphs']; start=c['first'];step=c['step']
    trueRows=trace.get(mapping(src,c),[])
    info={k:c[k] for k in ['key','num','tag','ch','page','oldLines','newLines','delta','action']}
    info.update(run=folder.name,trueRows=trueRows,paragraphOk=False)
    result.append(info)
    if not trueRows:
       info.update(problem='no-lines');continue
    info.update(move=trueRows[0][0]!=pg,split=len(set(pp for pp,y in trueRows))!=1)
    if info['move'] or info['split']:
       info.update(problem='moved' if info['move'] else 'split');continue
    old=glyphs(oldpdf,pg);now=glyphs(pdf,pg)
    # A page starts on identical coordinates upstream in every independently batched chapter.
    prefix=[g[:3] for g in old if g[2]<float(c['mask']['y'])]
    prefix2=[g[:3] for g in now if g[2]<trueRows[0][1]-step*.55]
    info['prefixSame']=prefix==prefix2
    truth=[];texts=[];counts=[]
    for p,y in trueRows:
       run=[g for g in now if abs(g[2]-y)<.49]
       truth+=run;counts.append(len(run))
       texts.append(''.join(t for x,wy,ww,wh,t in words[pg] if wy<=y<=wy+wh).replace(' ',''))
    offered=[]
    for i in range(c['newLines']):
       offered.append(''.join(g[0] for g in ink if abs(g[3]-start-i*step)<.49))
    info.update(textOk=''.join(texts)==''.join(offered),lineBreaksOk=texts==offered,newCounts=list(map(len,offered)),exactCounts=counts,
       lineCountOk=len(trueRows)==c['newLines'],outlineDiff=sum(g[1]!=q[0] for g,q in zip(ink,truth))+abs(len(truth)-len(ink)),
       dx=max((abs(g[2]-q[1]) for g,q in zip(ink,truth)),default=1e6),
       dy=max((abs(g[3]-q[2]) for g,q in zip(ink,truth)),default=1e6))
    info['paragraphOk']=all(info[k] for k in ['textOk','lineBreaksOk','lineCountOk']) and info['outlineDiff']==0 and max(info['dx'],info['dy'])<=.49
    if not info['paragraphOk']:
      info.update(problem='geometry' if info['lineCountOk'] and info['lineBreaksOk'] and info['outlineDiff']==0 else 'glyphs',preview=offered,actual=texts)
    info.update(taildiff(old,now,c,trueRows[-1][1]+step*.5))
 return result
def one(series,name,spec,source,group,identifier):
 loc=P/series/name/'full'/identifier
 loc.mkdir(parents=True,exist_ok=True)
 lines=source.split('\n')
 changed=set()
 for c in group:
    k=c['num']-1;assert k not in changed;changed.add(k)
    line=lines[k];at=c['pos']
    lines[k]=line[:at]+c['ins']+line[at+c['drop']:]
 expected='\n'.join(lines)
 for f in Path(spec['base']).iterdir():
    if f.name in ['main.aux','main.toc','main.lof','main.lot','inc-asset.pdf']:shutil.copyfile(f,loc/f.name)
 (loc/'main.tex').write_text(expected)
 build(loc,series+'/'+name+'/'+identifier)
 ret=checkpdf(name,spec,source,group,loc)
 (loc/'verdict.json').write_text(json.dumps(ret,ensure_ascii=False,indent=1))
 return ret
def judge(series,name,only=None):
 d=P/series/name
 spec=json.load(open(P/(name+'.cases.json')))
 raw=(Path(spec['base'])/'main.tex').read_text()
 assert sha256(raw.encode()).hexdigest()==spec['sha256']
 allcases={e['key']:e for e in map(json.loads,open(d/'patches.jsonl'))}
 assert len(allcases)==len(spec['cases'])
 groups=defaultdict(list)
 for c in allcases.values():
    if c['reason']=='paint':
       key=c['action']+str(c['group'])
       groups[key].append(c)
 results=[]
 for key,group in groups.items():
    if only and key not in only:continue
    assert len({c['ch'] for c in group})==len(group)
    ret=one(series,name,spec,raw,group,key)
    print(name,key,len(ret),Counter(r.get('problem','same' if r.get('tailOk') else 'tail') for r in ret),'prefixdiff',sum(not r.get('prefixSame') for r in ret),flush=True)
    for r in ret:
       r['single']=len(group)==1
       results.append(r)
    (d/'truth.json').write_text(json.dumps(results,ensure_ascii=False,indent=1))
 if not only:
    assert len(results)==sum(c['reason']=='paint' for c in allcases.values())
    (d/'truth.json').write_text(json.dumps(results,ensure_ascii=False,indent=1))
    print(name,'judge complete',len(results),flush=True)
def repeat(series,name):
 d=P/series/name
 spec=json.load(open(P/(name+'.cases.json')))
 raw=(Path(spec['base'])/'main.tex').read_text()
 allcases={e['key']:e for e in map(json.loads,open(d/'patches.jsonl'))}
 results=json.load(open(d/'truth.json'))
 for i,r in enumerate(results):
   if r.get('single') or r.get('prefixSame') and r.get('paragraphOk'):continue
   c=allcases[r['key']]
   res=one(series,name,spec,raw,[c],'only-'+r['key'])[0]
   res['single']=True
   results[i]=res
   print(name,r['key'],r.get('problem'),res.get('problem'),flush=True)
   (d/'truth.json').write_text(json.dumps(results,ensure_ascii=False,indent=1))
def steps(mode,series,names):
 for name in names:
  if mode=='judge':judge(series,name)
  elif mode=='repeat':repeat(series,name)
  else:raise ValueError(mode)
if __name__=='__main__':
 action,mode,series,*names=sys.argv[1:]
 if action=='child':steps(mode,series,names)
 else:
   try:
    for n in names:
      v=sorted(p.name.split('.')[0] for p in P.glob('f*.cases.json')) if n=='farm' else [n]
      label=guarded('acc-'+series+'-'+mode+'-'+n,['python3','-u','precision/judge.py','child',mode,series]+v)
      progress(label+' 全文組版・段落と下部の照合を完了。')
   finally:release()
