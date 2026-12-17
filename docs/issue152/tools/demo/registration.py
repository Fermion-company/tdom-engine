from scan import *
def offset(left,right,rect):
 # Compare an unchanged heading, in the right-hand (preview) area.
 xy=rect[:2]
 a=left.crop(rect)
 def score(u,v):
  b=right.crop((rect[0]+u,rect[1]+v,rect[2]+u,rect[3]+v))
  return ImageStat.Stat(ImageChops.difference(a,b)).mean[0]
 s,x,y=min((score(u,v),u,v)for u in range(-20,21,3)for v in range(-20,21,3))
 s,x,y=min((score(u,v),u,v)for u in range(x-3,x+4)for v in range(y-3,y+4))
 return [x,y,round(s,3),round(score(0,0),3)]
def run(tag):
 d,j=take(tag)
 if (d/'shift.json').exists():return json.load(open(d/'shift.json'))
 raw=json.loads((d/'signals.json').read_text())
 tick=j['handoff']
 pre=next(r for r in raw[::-1] if r['at']<tick-65 and r['body']>=4200)
 post=next(r for r in raw if r['at']>=tick-40 and r['ink']>=4200 and r['total']>500)
 def load(r):return Image.open(d/'raw'/r['file']).convert('L')
 a,b=map(load,(pre,post))
 values=[pre['file'],post['file'],offset(a,b,(1840,721,2200,789))]
 (d/'shift.json').write_text(json.dumps(values))
 return values
if __name__=='__main__':
 for t in sys.argv[1:] or sorted(i.stem for i in Path('.').glob('*.take')):
  if (take(t)[0]/'signals.json').exists():print(t,run(t))
