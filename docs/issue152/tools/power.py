from conditions import *
def progress(line):
    with (R/'PROGRESS-reopen.md').open('a') as f:print(f'[{stamp()} JST] {line}',file=f)
def release():
    if own():
        (S/'engine.lock/owner').unlink()
        (S/'engine.lock').rmdir()
        (S/'engine.want').unlink()
def acquire():
    (S/'engine.want').write_text('v0.1.36 reopen '+stamp()+' JST\n')
    while True:
        try:
            (S/'engine.lock').mkdir()
            break
        except FileExistsError:time.sleep(10)
    (S/'engine.lock/owner').write_text('holder: v0.1.36 reopen (codex) '+stamp()+' JST\n')
def check_power():
    s=state()
    if valid(s):return
    release()
    progress(f"電源条件未達。電池{s['pct']}%、低電力{s['low']}。印を返し60秒間隔で待機。")
    deadline=time.monotonic()+10800
    with open(R/'power-wait.jsonl','a') as f:
        print(json.dumps(s),file=f,flush=True)
        while not valid(s):
            if time.monotonic()>=deadline:
                progress('3時間経過。電源条件が戻らず待機終了。')
                raise SystemExit(30)
            time.sleep(min(60,max(0,deadline-time.monotonic())))
            s=state()
            print(json.dumps(s),file=f,flush=True)
    acquire()
    progress(f"電源条件復帰。{s['power']} {s['pct']}% で印を再取得。")
if __name__=='__main__':check_power()
