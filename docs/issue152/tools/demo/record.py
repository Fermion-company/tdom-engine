import sys,os,json,time,traceback,subprocess as sp
from pathlib import Path
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D.parent))
from power import *
assert os.environ.get("TDOM_MAX_CHECKPOINTS")=='8'
assert not own()
def note(msg):
 progress(msg)
 print(stamp(),msg,flush=True)
def record(s,v,paired):
 tag=f'{s}-{v}'
 while True:
  check_power()
  name='demo-'+tag+'-'+str(time.time_ns())
  loc=D/'takes'/name
  loc.mkdir()
  if v=='B':os.environ['TDOM_REOPEN_STATE_KEY_FILE']=str(R/'exp2/seal.key')
  else:os.environ.pop('TDOM_REOPEN_STATE_KEY_FILE',None)
  (loc/'trial').write_text(name)
  files=[('reopen-engine','2b10293'),('reopen-host','35926b82')] if v=='B' else [('mv/wt/new-engine','5778e73'),('mv/wt/new-host','9307e6ed')]
  for path,h in files:assert capture('git','-C',str(S/path),'rev-parse','HEAD').startswith(h)
  rc=trial(name,v,['nice','-n','10','node',str(D/'shoot.mjs'),str(s),v,str(loc)],paired)
  meta=json.loads((R/'guard'/(name+'.json')).read_text())
  (loc/'guard.json').write_text(json.dumps(meta,indent=2))
  if rc==0:
   assert meta['valid']
   j=json.load(open(loc/'raw.json'))
   note(f"収録 {tag} {name}、開く→通常 {j['handoff']} ms、原画 {len(j['frames'])} 枚。")
   (D/(tag+'.take')).write_text(name)
   return key(meta['before'])
  reason='power/lid/sleep/load' if rc!=1 else (R/'guard'/(name+'.log')).read_text()[-650:]
  with open(D/'retries.jsonl','a') as f:print(json.dumps([name,reason],ensure_ascii=False),file=f)
  note(f'収録 {name} 不採用。{str(reason)[-180:]}')
  if rc==1:raise RuntimeError(name)
  if rc==31 and paired and key(state())!=paired:raise RuntimeError('pair condition changed')
try:
 acquire()
 for spec in sys.argv[1:]:
  s=int(spec.split('-')[0]);assert s in range(1,11)
  vs=spec.split('-')[1] if '-' in spec else 'BA'
  paired=None
  for v in vs:
   assert v in ('B','A')
   if len(vs)==1:
    file=D/(str(s)+'-'+('B' if v=='A' else 'A')+'.take')
    if file.exists():paired=key(json.load(open(D/'takes'/file.read_text()/'guard.json'))['before'])
   paired=record(s,v,paired)
finally:
 for i in range(180):
  if all(sp.run(['pgrep','-x',exe],stdout=sp.DEVNULL).returncode for exe in ['lualatex','luahbtex']):break
  time.sleep(.2)
 else:raise RuntimeError('TeX still running')
 release()
