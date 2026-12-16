from pathlib import Path
import json,re,random,hashlib,shutil,collections
P=Path(__file__).resolve().parent
R=P.parent
E=R.parent/'reopen-engine'
B=P/'books'
B.mkdir(exist_ok=True)
seed=247172311
addition='この箇所では定義の意味をいくつかの例で確かめ、途中で現れる用語をもう一度整理してから次の説明へ進むことにする。'
engadd=' This passage checks the definitions against several examples and then reviews the terms that occur before the next explanation begins. '
def pin(name,case):
 return dict(case,key=name+'-'+case['tag']+'-'+case['action'])
def write(name,original,cases,**more):
 out={'name':name,'seed':seed,'sha256':hashlib.sha256(original.encode()).hexdigest(),**more,'cases':[pin(name,k) for k in cases]}
 (P/(name+'.cases.json')).write_text(json.dumps(out,ensure_ascii=False,indent=1))
def books(n):
 rng=random.Random(seed+n)
 name='b'+str(n)
 base=R/('prepared/projects/' if n==196 else 'projects')/name
 s=(base/'main.tex').read_text()
 by=collections.defaultdict(list)
 for lineno,line in enumerate(s.splitlines(),1):
  m=re.match(r'Mk(\d+)x(\d+)p(\d+) ',line)
  if m:by[int(m[1])].append((lineno,line))
 assert len(by) in [20,31]
 extra=set(rng.sample(sorted(by),100%len(by)))
 cases=[]
 for ch,v in by.items():
  for r,(num,line) in enumerate(rng.sample(v,100//len(by)+int(ch in extra))):
   tag=line.split(' ')[0]
   start=len(tag)+1
   end=line.index('式(')
   mid=rng.randint(start+36,end-30)
   digit=rng.choice([m.start() for m in re.finditer(r'\d',line) if start<=m.start()<end])
   a=rng.randint(start+16,end-54)
   for action,pos,d,ins in [('insert',mid,0,'追記'),('digit',digit,1,''),('grow',mid,0,addition),('shrink',a,53,'')]:
    cases.append(dict(num=num,tag=tag,ch=ch,group=r,action=action,pos=pos,drop=d,ins=ins))
 assert len(cases)==400
 write(name,s,cases,doc=str(R/'projects'/name),base=str(base),expect='structured',fixture=name)
def farm():
 for no,info in enumerate(json.load(open(E/'corpus/manifest.json'))['docs'],1):
  src=(E/'corpus'/info['file']).resolve()
  s=src.read_text()
  lines=s.splitlines(True);cand=[];ok=False;prev=0
  for i,ll in enumerate(lines):
   if '\\begin{document}' in ll: ok=True;continue
   if '\\end{document}' in ll:break
   l=ll.strip()
   item=l.startswith('\\item ')
   if item:
    l=l[6:]
    prev=0
   if l.startswith('f(x) ='):continue
   if not ok or not l or not re.match('[A-Za-zぁ-龥]',l) or '&' in l or l.startswith(('node','width','height','colback','title=')):prev=0;continue
   if prev:continue
   if re.match(r'\w+\s*=',l) or len(l)<9:continue
   prev=1
   m=re.match(r'[^$\\{}\[\]~&%#^_]+',(l if item else ll.rstrip()))
   if not m or len(m[0].strip())<5:continue
   cand.append((i+1,m[0],ll.index(l) if item else 0))
  rng=random.Random(seed+no)
  samples=rng.sample(cand,min(5,len(cand)))
  assert samples,info
  if no==14 and not any(135<=x[0]<165 for x in samples):
   samples[0]=rng.choice([x for x in cand if 135<=x[0]<165])
  print(no,src.name,len(cand),[v[0] for v in samples])
  for variant in ['raw','erase']:
   name='f%02d%s'%(no,'e' if variant=='erase' else '')
   base=B/name;base.mkdir(exist_ok=True)
   if no==7:shutil.copyfile(E/'corpus/inc-asset.pdf',base/'inc-asset.pdf')
   cases=[];l2=lines.copy()
   for j,(num,head,begin) in enumerate(samples):
    japanese=no==4
    extra=addition if japanese else engadd
    if japanese:pos=len(head)//2
    else:pos=min([m.start() for m in re.finditer(' ',head) if m.start()>0] or [len(head)//2],key=lambda k:abs(k-len(head)//2))
    pos+=begin
    tag='L'+str(num)
    if variant=='raw':
     edits=[('insert',pos,0,'追記' if japanese else 'XY'),('grow',pos,0,extra)]
    else:
     prefix='23'+extra
     l=lines[num-1]
     l2[num-1]=l[:pos]+prefix+l[pos:]
     edits=[('digit',pos+1,1,''),('shrink',pos+2,len(extra),'')]
    for action,at,d,ins in edits:cases.append(dict(num=num,tag=tag,ch=0,group=j,action=action,pos=at,drop=d,ins=ins))
   text=''.join(l2)
   (base/'main.tex').write_text(text)
   write(name,text,cases,doc=str(base),base=str(base),fixture=src.name,expect=info['expect'],variant=variant)
if __name__=='__main__':
 books(196);books(128);farm()
