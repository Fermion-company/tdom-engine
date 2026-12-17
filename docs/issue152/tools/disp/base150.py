# The 150% "before" numbers: the commits before the display fixes, run under
# the opus-display lock, then the worktrees go back to their branches.
import sys,os,time,subprocess as sp
from pathlib import Path
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D))
from dlock import *
assert os.environ.get('TDOM_MAX_CHECKPOINTS')=='8'
E,H=S/'reopen-engine',S/'reopen-host'
def git(*a):sp.run(['git',*a],check=True)
name='base150-'+str(int(time.time()))
try:
    acquire();check_power()
    for wt in (E,H):assert not capture('git','-C',str(wt),'status','--porcelain','--untracked-files=no').strip()
    git('-C',str(E),'checkout','-q','--detach','2b10293');git('-C',str(H),'checkout','-q','--detach','35926b82')
    rc=trial(name,'B',['nice','-n','10','node',str(D/'measure.mjs'),'150',str(D/'runs'/name)])
    print(name,'rc',rc,flush=True)
finally:
    try:
        git('-C',str(E),'checkout','-q','reopen-provisional');git('-C',str(H),'checkout','-q','reopen-provisional-host')
    finally:
        try:settle()
        finally:release()
