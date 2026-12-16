from pathlib import Path
import sys,os,subprocess,time,shutil,json,datetime as dt
P=Path(__file__).resolve().parent
R=P.parent
sys.path.insert(0,str(R))
from power import *
def guarded(label,command):
 if not own():acquire()
 name=label
 while True:
  check_power()
  while (R/'guard'/(name+'.json')).exists():name+='r'
  rc=trial(name,'B',command)
  if rc==0:return name
  if rc==1:raise SystemExit('trial failed: '+name)
  progress('条件が変わり '+name+' を破棄。全体を再試行。')
def gate(folder,kind):
 # Every launch within a guarded measurement has the same restrictions.
 assert own() and os.environ['TDOM_MAX_CHECKPOINTS']=='8'
 begin=time.monotonic()
 while os.getloadavg()[0]>=8:
    if time.monotonic()-begin>=300:raise RuntimeError('sustained load, end run and return mark')
    time.sleep(10)
 s=state()
 assert valid(s)
 load=os.getloadavg()[0]
 assert load<8
 for proc in ['lualatex','luahbtex']:
    for _ in range(25):
      if sp.run(['pgrep','-x',proc],stdout=sp.DEVNULL).returncode!=0:break
      time.sleep(.25)
    else:raise RuntimeError('TeX still running')
 with (P/'subruns.jsonl').open('a') as f:print(json.dumps(dict(name=folder,kind=kind,state=s,load1=load)),file=f,flush=True)
def build(folder,name,passes=1):
 for i in range(passes):
    gate(name,'full'+str(i+1))
    with (folder/f'pass{i+1}.out').open('w') as f:
      sp.run(['lualatex','-no-shell-escape','-interaction=nonstopmode','-halt-on-error','-file-line-error','-synctex=1','main.tex'],cwd=folder,stdout=f,stderr=sp.STDOUT,check=True,timeout=150)
    assert (folder/'main.pdf').is_file() and (folder/'main.synctex.gz').is_file()
def collect(series,names):
 for name in names:
   spec=json.loads((P/(name+'.cases.json')).read_text())
   if name.startswith('f'):
    folder=Path(spec['base'])
    build(folder,series+'-'+name,2)
   gate(series+'-'+name,'cp0')
   sp.run(['node','precision/collect.mjs',series,name],env={**os.environ,'TDOM_REOPEN_PREVIEW':'1'},check=True,timeout=440)
   count=json.loads((P/series/name/'counts.json').read_text())
   assert sum(count.values())==len(spec['cases'])
   print('done',name,count,flush=True)
   if not name.startswith('f') or name.endswith(('05e','10e','15e')):progress(f'{series}/{name} まで段落の照合・描画を実行、{name} は {count}。')
if __name__=='__main__':
 mode,series,*names=sys.argv[1:]
 if mode=='child':
    collect(series,names)
 elif mode=='collect':
   try:
    for name in names:
      arg=sorted(f.name.split('.')[0] for f in P.glob('f*.cases.json')) if name=='farm' else [name]
      label=guarded('acc-'+series+'-'+name,['python3','-u','precision/guarded.py','child',series]+arg)
      progress(label+' 実行完了。電源・負荷・Sleep等の条件を確認。')
   finally:release()
