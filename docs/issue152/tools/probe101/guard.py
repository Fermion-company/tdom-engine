from pathlib import Path
import sys,os,time,json,subprocess as sp
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D.parent))
from power import *
assert os.environ.get('TDOM_MAX_CHECKPOINTS')=='8'
assert not own()
acquire()
try:
 while True:
    name='cp101-'+sys.argv[1]+'-'+str(time.time_ns())
    check_power()
    info=dict(name=name,vm=capture('vm_stat'),load=os.getloadavg(),mem=capture('sysctl','-n','hw.memsize'))
    (D/(name+'.json')).write_text(json.dumps(info))
    rc=trial(name,'B',['nice','-n','10','node',str(D/'probe.mjs'),*sys.argv[1:]])
    print((D.parent/'guard'/(name+'.log')).read_text()[-1200:])
    if rc in (0,1):sys.exit(rc)
    progress('環境条件が変わったため破棄 '+name)
finally:
    for i in range(180):
        if all(sp.run(['pgrep','-x',exe],stdout=sp.DEVNULL).returncode for exe in ['lualatex','luahbtex']):break
        time.sleep(.2)
    else:raise RuntimeError('TeX still running, check before releasing')
    release()
