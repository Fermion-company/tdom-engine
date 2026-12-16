from view import *
from PIL import ImageChops,ImageStat
import statistics,sys,os
def timeline(j):
 duration=j['cut']
 nf=math.ceil(duration*.03)
 inst={}
 for x in sorted(j['frames'],key=lambda k:k['epoch']):
  at=x['epoch']-j['openEpochMs']
  ix=max(0,math.ceil(at*.03))
  if ix<nf:inst[ix]=x
 if 0 not in inst:inst[0]=j['frames'][0]
 return nf,dict(sorted(inst.items()))
def scan(tag):
 d,j=take(tag)
 data=[]
 prev=None;prevred=False
 nf,m=timeline(j)
 fname={r['file']:k for k,r in m.items()}
 prevview=None
 for r in sorted(j['frames'],key=lambda q:q['epoch']):
  at=round(r['epoch']-j['openEpochMs'],2)
  if at>j['cut']:continue
  f=r['file']
  with Image.open(d/'raw'/f)as im:
   assert im.size==(3200,2000)
   im.draft('RGB', (1600,1000))
   assert im.size==(1600,1000)
   red=im.crop((1574,82,1598,111))
   red=sum(r>165 and r>g+90 and r>b+70 for r,g,b in red.getdata())>=8
   paper=im.crop((900,175,1540,905)).convert('L')
   p=paper.crop((15,335,575,426))
   allgray=im.convert('L')
   cropped=allgray.resize((160,100),Image.Resampling.BOX)
   pc=paper.histogram()
   ink=sum(pc[:200]); body=sum(p.histogram()[:200])
   row=dict(at=at,file=f,frame=fname.get(f),ink=ink,body=body,red=red,first=sum(p.crop((70,17,360,46)).histogram()[:200]))
   if prev:
    for key,v,u in [('diff',p,prev),('total',paper,prevview)]:
     hist=ImageChops.difference(u,v).histogram()
     row[key]=sum(hist[50:])
   if red!=prevred:row['redChange']=True
   if row['frame'] is not None:
    with open(d/'tiny.bin','ab' if data else 'wb')as fp:fp.write(cropped.tobytes())
   prev,prevred,prevview=p,red,paper
   data.append(row)
 (d/'signals.json').write_text(json.dumps(data))
 report(d,j,data)
def report(d,j,data):
 print(d.name,j['handoff'],j['cut'],'frames',len(data),'exact',j['exact'])
 for x in data:
  if x.get('diff',0)>90 or x.get('total',0)>1900 or x.get('redChange'):
   print(x['file'].split('.')[0],x['at'],x['frame'],x['ink'],x['body'],x.get('diff'),x.get('total'),'*' if x['red']else'-')
if __name__=='__main__':
 for tag in sys.argv[1:]:
  d,j=take(tag)
  if (d/'signals.json').exists():report(d,j,json.loads((d/'signals.json').read_text()))
  else:scan(tag)
