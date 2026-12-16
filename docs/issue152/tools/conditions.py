from pathlib import Path
import json,re,sys,os,subprocess as sp,time,datetime as dt,signal
R=Path(__file__).resolve().parent
S=R.parent
def stamp():return dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
def capture(*args):return sp.check_output(args,text=True)
def state():
    lid=re.search(r'"AppleClamshellState"\s*=\s*(Yes|No)',capture('ioreg','-r','-k','AppleClamshellState','-d','4'))[1]
    settings=capture('pmset','-g')
    low=int(re.search(r'lowpowermode\s+(\d+)',settings)[1])
    battery=capture('pmset','-g','batt')
    power=re.search(r"drawing from '([^']+)'",battery)[1]
    pct=int(re.search(r'(\d+)%',battery)[1])
    return dict(at=stamp(),lid=lid,power=power,pct=pct,low=low,sleepDisabled=bool(re.search(r'SleepDisabled\s+1',settings)))
def valid(s):return not s['low'] and (s['power']=='AC Power' or s['power']=='Battery Power' and s['pct']>=30)
def key(s):return (s['lid'],s['power'])
def sleep_log():
    with sp.Popen(['pmset','-g','log'],stdout=sp.PIPE,stderr=sp.DEVNULL) as p:
        out=sp.check_output(['awk',r'$1~/^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ && $4~/^(Sleep|Wake|DarkWake)$/ {print $1,$2,$3,$4}'],stdin=p.stdout,env={**os.environ,'LC_ALL':'C'},text=True)
        if p.wait()!=0:raise RuntimeError('pmset log failed')
    return out.splitlines()
def own():
    f=S/'engine.lock/owner'
    return f.exists() and f.read_text().startswith('holder: v0.1.36 reopen (codex)') and (S/'engine.want').read_text().startswith('v0.1.36 reopen')
def count():
    ps=capture('ps','aux')
    return sum('lualatex' in l for l in ps.splitlines())
def wait_load(name):
    from power import release,acquire,check_power,progress
    threshold=4 if re.match('^[AC]31[1-6]r*$',name) else 8
    start=time.monotonic()
    high=False
    while True:
        load=os.getloadavg()[0]
        if load<threshold:
            if not own():
                acquire()
                check_power()
                continue
            break
        if not high:
            high=True
            progress(f'{name} 直前負荷 {load:.2f}。{threshold}未満まで待機。')
        with open(R/'checks6/wait-load.jsonl','a') as f:
            print(json.dumps(dict(name=name,at=stamp(),load=load)),file=f)
        if own() and time.monotonic()-start>=300:release()
        time.sleep(30)
        if not valid(state()):
            if not own():acquire()
            check_power()
    if high:progress(f'{name} 直前負荷 {load:.2f} に低下。')
def trial(name,side,cmd,paired=None):
    assert own()
    dest=R/'guard'/(name+'.json')
    assert not dest.exists(),str(dest)
    obj={'side':side,'name':name,'initial':state(),'valid':False}
    def save():
        dest.write_text(json.dumps(obj,indent=2,ensure_ascii=False)+'\n')
    save()
    if not valid(obj['initial']):return 30
    wait_load(name)
    obj['beforeSleep']=sleep_log()[-4:]
    before=obj['before']=state()
    print(name,'before',before,flush=True)
    save()
    if not valid(before):return 30
    if paired and key(before)!=tuple(paired):return 31
    for pname in ['lualatex','luahbtex']:
        if sp.run(['pgrep','-x',pname],stdout=sp.DEVNULL).returncode==0:raise RuntimeError('TeX busy')
    assert own() and side in ('A','B')
    engine,host=(S/'mv/wt/new-engine',S/'mv/wt/new-host') if side=='A' else (S/'reopen-engine',S/'reopen-host')
    env={**os.environ,'TDOM_MAX_CHECKPOINTS':'8','TDOM_ENGINE_DIR':str(engine),'HOST':str(host),'TDOM_REAL_HOST_MODULES':str(S/'data152/node_modules'),'PATH':'/Library/TeX/texbin:'+os.environ['PATH'],'DEVELOPER_DIR':'/Library/Developer/CommandLineTools','TMPDIR':str(R/'tmp')+'/'}
    env.pop('TDOM_TRACE_JOB',None)
    env.pop('TDOM_REOPEN_PREVIEW',None)
    env.pop('NODE_OPTIONS',None)
    obj.update(engine=capture('git','-C',str(engine),'rev-parse','HEAD').strip(),host=capture('git','-C',str(host),'rev-parse','HEAD').strip())
    obj.update(load1=os.getloadavg()[0])
    save()
    if obj['load1']>=8:
        print(name,'prelaunch load high',obj['load1'],flush=True)
        return 31
    started=time.monotonic()
    with open(R/'guard'/(name+'.log'),'w') as log:
        p=sp.Popen(cmd,cwd=R,env=env,stdout=log,stderr=sp.STDOUT,start_new_session=True)
        obj.update(pid=p.pid,start=stamp(),peak=0)
        save()
        nextcheck=started+4
        while p.poll() is None:
            n=count()
            obj['peak']=max(n,obj['peak'])
            if n>30:
                obj['oomStop']=True
                os.killpg(p.pid,signal.SIGSTOP)
                sp.run(['pkill','-9','lualatex'])
                os.killpg(p.pid,signal.SIGKILL)
                p.wait()
                break
            if time.monotonic()>nextcheck:
                s=state()
                if not valid(s) or key(before)!=key(s):obj['change']=s
                nextcheck=time.monotonic()+4
            try:p.wait(timeout=0.9)
            except sp.TimeoutExpired:pass
    end=stamp()
    obj.update(end=end,duration=round(time.monotonic()-started,3),rc=p.returncode)
    after=obj['after']=state()
    save()
    events=sleep_log()
    obj.update(afterSleep=events[-4:],sleep=[l for l in events if before['at']<=l[:19]<=end])
    obj['valid']=not obj['sleep'] and 'change' not in obj and valid(after) and key(before)==key(after) and p.returncode==0
    save()
    print(name,'after',after,'duration',obj['duration'],'sleep',obj['sleep'],'peak',obj['peak'],'rc',p.returncode,'valid',obj['valid'],flush=True)
    if not valid(after):return 30
    if p.returncode:return 1
    return 0 if obj['valid'] else 31
if __name__=='__main__':sys.exit(trial(sys.argv[1],sys.argv[2],sys.argv[3:]))
