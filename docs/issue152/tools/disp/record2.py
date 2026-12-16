# Copy of demo/record.py for the display fixes (Opus): B only, the commits
# under test, the opus-display lock (dlock.py), takes in disp/takes.
import sys,os,json,time,subprocess as sp
from pathlib import Path
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D))
from dlock import *
assert os.environ.get("TDOM_MAX_CHECKPOINTS")=='8'
ENGINE,HOST=sys.argv[1],sys.argv[2]
def note(msg):
 progress(msg)
 print(stamp(),msg,flush=True)
def record(s):
 tag=f'{s}-B'
 for attempt in range(3):
  name='demo-'+tag+'-'+str(time.time_ns())
  loc=D/'takes'/name
  loc.mkdir(parents=True)
  (loc/'trial').write_text(name)
  for path,h in [('reopen-engine',ENGINE),('reopen-host',HOST)]:
   assert capture('git','-C',str(S/path),'rev-parse','HEAD').startswith(h)
   assert not capture('git','-C',str(S/path),'status','--porcelain','--untracked-files=no').strip(),path
  rc=trial(name,'B',['nice','-n','10','node',str(D/'shoot2.mjs'),str(s),'B',str(loc)])
  meta=json.loads((D/'guard'/(name+'.json')).read_text())
  (loc/'guard.json').write_text(json.dumps(meta,indent=2))
  if rc==0:
   assert meta['valid']
   j=json.load(open(loc/'raw.json'))
   note(f"撮り直し {tag} {name}、開く→通常 {j['handoff']} ms、原画 {len(j['frames'])} 枚。")
   (D/(tag+'.take')).write_text(name)
   return
  reason='power/lid/sleep/load' if rc!=1 else (D/'guard'/(name+'.log')).read_text()[-650:]
  with open(D/'retries.jsonl','a') as f:print(json.dumps([name,reason],ensure_ascii=False),file=f)
  note(f'撮り直し {name} 不採用。{str(reason)[-180:]}')
  if rc==1:raise RuntimeError(name)
 raise RuntimeError('three takes refused: '+tag)
try:
 acquire();check_power()
 for spec in sys.argv[3:]:
  record(int(spec))
  settle()
finally:
 try:settle()
 finally:release()
