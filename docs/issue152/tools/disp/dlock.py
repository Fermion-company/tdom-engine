# Opus display work: the same engine.want / engine.lock queue as power.py,
# with its own holder name so the Codex scripts never mistake it for theirs.
import sys,os,json,time,re,signal,subprocess as sp
from pathlib import Path
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D.parent))
import conditions as C
from conditions import R,S,stamp,state,valid,key,sleep_log,count,capture
HOLDER='holder: v0.1.36 reopen (opus-display)'
WANT='v0.1.36 reopen (opus-display)'
def progress(line):
    with (R/'PROGRESS-reopen.md').open('a') as f:print(f'Opus: [{stamp()} JST] {line}',file=f)
def own():
    f=S/'engine.lock/owner'
    return f.exists() and f.read_text().startswith(HOLDER)
def acquire():
    while True:
        try:
            if not (S/'engine.want').exists():(S/'engine.want').write_text(WANT+' '+stamp()+' JST\n')
            (S/'engine.lock').mkdir()
            break
        except FileExistsError:time.sleep(10)
    (S/'engine.lock/owner').write_text(HOLDER+' pid '+str(os.getpid())+' '+stamp()+' JST\n')
    (S/'engine.want').write_text(WANT+' '+stamp()+' JST\n')
def release():
    if own():
        (S/'engine.lock/owner').unlink()
        (S/'engine.lock').rmdir()
        w=S/'engine.want'
        if w.exists() and w.read_text().startswith(WANT):w.unlink()
def check_power():
    s=state()
    if valid(s):return
    release()
    progress(f"電源条件未達。電池{s['pct']}%、低電力{s['low']}。印を返して待機。")
    deadline=time.monotonic()+10800
    while not valid(s):
        if time.monotonic()>=deadline:raise SystemExit(30)
        time.sleep(60);s=state()
    acquire()
def wait_load(name,threshold=8):
    start=time.monotonic();high=False
    while True:
        load=os.getloadavg()[0]
        if load<threshold:
            if not own():
                acquire();check_power();continue
            break
        if not high:
            high=True;progress(f'{name} 直前負荷 {load:.2f}。{threshold}未満まで待機。')
        if own() and time.monotonic()-start>=300:release()
        time.sleep(30)
        if not valid(state()):
            if not own():acquire()
            check_power()
def trial(name,side,cmd,paired=None,extra_env=None):
    assert own()
    dest=D/'guard'/(name+'.json')
    dest.parent.mkdir(exist_ok=True)
    assert not dest.exists(),str(dest)
    obj={'side':side,'name':name,'initial':state(),'valid':False}
    def save():dest.write_text(json.dumps(obj,indent=2,ensure_ascii=False)+'\n')
    save()
    if not valid(obj['initial']):return 30
    wait_load(name)
    obj['beforeSleep']=sleep_log()[-4:]
    before=obj['before']=state();save()
    if not valid(before):return 30
    if paired and key(before)!=tuple(paired):return 31
    for pname in ['lualatex','luahbtex']:
        if sp.run(['pgrep','-x',pname],stdout=sp.DEVNULL).returncode==0:raise RuntimeError('TeX busy')
    if sp.run(['pgrep','-f','^[^ ]*node server\\.js'],stdout=sp.DEVNULL).returncode==0:raise RuntimeError('engine busy')
    assert own()
    engine,host=(S/'mv/wt/new-engine',S/'mv/wt/new-host') if side=='A' else (S/'reopen-engine',S/'reopen-host')
    env={**os.environ,'TDOM_MAX_CHECKPOINTS':'8','TDOM_ENGINE_DIR':str(engine),'HOST':str(host),'TDOM_REAL_HOST_MODULES':str(S/'data152/node_modules'),'PATH':'/Library/TeX/texbin:'+os.environ['PATH'],'DEVELOPER_DIR':'/Library/Developer/CommandLineTools','TMPDIR':str(R/'tmp')+'/'}
    for k in ['TDOM_TRACE_JOB','TDOM_REOPEN_PREVIEW','NODE_OPTIONS']:env.pop(k,None)
    if side=='B':env['TDOM_REOPEN_STATE_KEY_FILE']=str(R/'exp2/seal.key')
    else:env.pop('TDOM_REOPEN_STATE_KEY_FILE',None)
    env.update(extra_env or {})
    obj.update(engine=capture('git','-C',str(engine),'rev-parse','HEAD').strip(),host=capture('git','-C',str(host),'rev-parse','HEAD').strip(),
      engineDirty=capture('git','-C',str(engine),'status','--porcelain','--untracked-files=no').strip(),hostDirty=capture('git','-C',str(host),'status','--porcelain','--untracked-files=no').strip())
    obj.update(load1=os.getloadavg()[0]);save()
    if obj['load1']>=8:return 31
    started=time.monotonic()
    with open(D/'guard'/(name+'.log'),'w') as log:
        p=sp.Popen(cmd,cwd=R,env=env,stdout=log,stderr=sp.STDOUT,start_new_session=True)
        obj.update(pid=p.pid,start=stamp(),peak=0);save()
        nextcheck=started+4
        while p.poll() is None:
            n=count();obj['peak']=max(n,obj['peak'])
            if n>30:
                obj['oomStop']=True
                os.killpg(p.pid,signal.SIGSTOP);sp.run(['pkill','-9','lualatex']);os.killpg(p.pid,signal.SIGKILL);p.wait();break
            if time.monotonic()>nextcheck:
                s=state()
                if not valid(s) or key(before)!=key(s):obj['change']=s
                nextcheck=time.monotonic()+4
            try:p.wait(timeout=0.9)
            except sp.TimeoutExpired:pass
    end=stamp()
    obj.update(end=end,duration=round(time.monotonic()-started,3),rc=p.returncode)
    after=obj['after']=state();save()
    events=sleep_log()
    obj.update(afterSleep=events[-4:],sleep=[l for l in events if before['at']<=l[:19]<=end])
    obj['valid']=not obj['sleep'] and 'change' not in obj and valid(after) and key(before)==key(after) and p.returncode==0
    save()
    print(name,'duration',obj['duration'],'sleep',obj['sleep'],'peak',obj['peak'],'rc',p.returncode,'valid',obj['valid'],flush=True)
    if not valid(after):return 30
    if p.returncode:return 1
    return 0 if obj['valid'] else 31
def settle():
    for i in range(180):
        if all(sp.run(['pgrep','-x',exe],stdout=sp.DEVNULL).returncode for exe in ['lualatex','luahbtex']):return
        time.sleep(.2)
    raise RuntimeError('TeX still running')
def run_one(name,side,cmd,**kw):
    assert os.environ.get('TDOM_MAX_CHECKPOINTS')=='8'
    try:
        acquire();check_power()
        return trial(name,side,cmd,**kw)
    finally:
        try:settle()
        finally:release()
if __name__=='__main__':
    # python3 dlock.py NAME SIDE cmd...
    rc=run_one(sys.argv[1],sys.argv[2],sys.argv[3:])
    sys.exit(rc)
