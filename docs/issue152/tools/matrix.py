from power import *
def get(name):
    return json.loads((R/'guard'/(name+'.json')).read_text())
def read(name):
    return list(map(json.loads,(R/(name+'.jsonl')).read_text().splitlines()))
def validate(name,n):
    if n==438:
        res=json.loads((R/(name+'.json')).read_text())
        assert all(i['ok'] for i in res['fps'].values())
        return res['opens'][0]['deltas'][0]['ink']
    data=read(name)
    fps=next(e for e in data if e['event']=='preflight')
    assert fps['window']['ok'] and fps['iframe']['ok']
    assert fps['viewer']['ok'] and any(e['event']=='afterFrames' and e['iframe']['ok'] and e['window']['ok'] for e in data)
    assert any(e['event']=='liveFrameRate' for e in data)
    assert any(e['event']=='final' and e['pages']==n for e in data)
    return next(e for e in data if e['event']=='visible')['delayMs']
def run(n,mode,side,round,paired,series):
    root=f"{series}{n}{mode[0]}{round}{side}"
    label=root
    while True:
        dest=R/'guard'/(label+'.json')
        if not dest.exists():
            check_power()
            if paired and paired!=key(state()):return None
            cmd=['node','run.mjs','b'+str(n),mode,label] if n!=438 else ['python3','large.py',mode,label,side]
            rc=trial(label,side,cmd,paired)
            if rc==30:check_power()
            if rc==31 and paired and key(state())!=paired:return None
            if rc==1:
                log=(R/'guard'/(label+'.log')).read_text()
                if 'FRAME_RATE_BELOW_50' in log and label.count('r')<2:
                    progress(label+' 描画頻度条件に届かず棄却。同条件で再試行。')
                    label+='r'
                    continue
                raise SystemExit('driver error '+label)
        data=get(label)
        if data['valid'] and data['load1']<8 and (not paired or key(data['before'])==paired):
            t=validate(label,n)
            return dict(name=label,side=side,delay=t,condition=key(data['before']))
        label+='r'
def matrix(series,sizes):
    pairs=R/(series+'-pairs.jsonl')
    for n in sizes:
        for i in range(1,1+(5 if n==196 else 3)):
            for mode in ['immediate','boot']:
                tag=f'{n}-{mode}-{i}'
                if pairs.exists() and any(json.loads(s)['id']==tag for s in pairs.read_text().splitlines()):continue
                order='BA' if i%2 else 'AB'
                rep=series
                while True:
                    a=run(n,mode,order[0],i,None,rep)
                    b=run(n,mode,order[1],i,a['condition'],rep)
                    if b:break
                    progress(tag+' 電源または蓋の状態が異なり、組を取り直す。')
                    rep+='x'
                with pairs.open('a') as f:print(json.dumps(dict(id=tag,results=[a,b])),file=f)
                progress(f"{n}ページ {mode} {i}組目 {a['name']} {a['delay']}ms / {b['name']} {b['delay']}ms。{a['condition']}、Sleep等なし。")
if __name__=='__main__':matrix(sys.argv[1],list(map(int,sys.argv[2:])))
