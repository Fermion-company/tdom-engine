from pathlib import Path
from PIL import Image,ImageDraw
import json,sys,math
def take(name):
 p=Path(name+'.take')
 d=Path('takes')/p.read_text() if p.exists() else sorted(Path('takes').glob('demo-'+name+'-*'))[-1]
 j=json.loads((d/'raw.json').read_text())
 return d,j
def frame(s,ms):
 d,j=take(s);a=j['frames']
 f=[r for r in a if r['epoch']-j['openEpochMs']<=ms]
 f=f[-1] if f else a[0]
 return d/'raw'/f['file'],f['epoch']-j['openEpochMs']
def montage(pairs,box=(1800,888,2550,1220),columns=2,out='qc.jpg',shrink=1):
 w,h=box[2]-box[0],box[3]-box[1]
 result=Image.new('RGB',(w*columns,(h+18)*math.ceil(len(pairs)/columns)),'#253045')
 draw=ImageDraw.Draw(result)
 for i,(name,ms)in enumerate(pairs):
  f,when=frame(name,ms)
  im=Image.open(f);assert im.size==(3200,2000)
  crop=im.crop(box);x=i%columns*w;y=i//columns*(h+18)
  result.paste(crop,(x,y+18));draw.text((x+4,y+1),f'{name}  {when:.1f}  frame {f.stem}',fill='white')
 if shrink!=1:result.thumbnail((int(result.width/shrink),int(result.height/shrink)))
 result.save(out,quality=93)
if __name__=='__main__':montage([(sys.argv[1],int(x))for x in sys.argv[2:]],box=(1810,1010,2440,1210))
