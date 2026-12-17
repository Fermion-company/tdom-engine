import sys,os,time,json
from pathlib import Path
Z=Path(__file__).resolve().parent
sys.path.insert(0,str(Z.parent))
from runchecks6 import *
assert not own()
assert os.environ.get('TDOM_MAX_CHECKPOINTS')=='8'
try:
 acquire()
 check_power()
 suffix='exp2-'+str(time.time_ns())
 hot=single('hot-'+suffix,'B',['bash','-c','cd "$TDOM_ENGINE_DIR" && nice -n 10 node --test tests/hot-path.test.js'])
 assert 'pass 83' in (R/'guard'/(hot+'.log')).read_text()
 progress(hot+' 83件通過。farmの基準版と実装版を同一条件で比較。')
 cmd=['bash','-c','cd "$TDOM_ENGINE_DIR" && nice -n 10 npm run farm']
 a=single('farm-A-'+suffix,'A',cmd,expected=1)
 b=single('farm-B-'+suffix,'B',cmd,key(get(a)['before']),1)
 assert b
 farm(a,b)
 (Z/'checks.json').write_text(json.dumps([hot,a,b]))
 progress(a+'・'+b+' 時間以外は全行一致。')
finally:
 release()
