from encode import *
from datetime import datetime
guard=Path('../guard')
seen=set()
while not Path('stop-render').exists():
 time.sleep(.7)
 files=sorted(guard.glob('demo-*.json'),key=lambda x:x.stat().st_mtime)
 cur=files[-1]
 if cur in seen:continue
 try:g=json.loads(cur.read_text())
 except ValueError:continue
 if not g.get('end') or g.get('rc')!=0:continue
 seen.add(cur)
 if time.time()-datetime.fromisoformat(g['end']).timestamp()>2.7:continue
 pending=[]
 for p in sorted(Path('.').glob('*.take'),key=lambda x:-x.stat().st_mtime):
  d,j=take(p.stem)
  if (d/'media.json').exists():continue
  pending.append((p.stem,d,j))
 if not pending:continue
 name,d,j=next((x for x in pending if x[2]['cut']<29300),pending[0])
 print(datetime.now().isoformat(),cur.stem,'processing',name,flush=True)
 if not (d/'signals.json').exists():scan(name)
 elapsed=time.time()-datetime.fromisoformat(g['end']).timestamp()
 if elapsed+j['cut']*.00054<19:encode(name)
 elif elapsed+j['cut']*.00041<18 and not Path(name+'.mp4').exists():encode(name,False)
 print(datetime.now().isoformat(),'idle',flush=True)
