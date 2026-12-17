set -eu
cd "$Z"
for n in 196 128;do
 python3 task.py fresh save "$n"
 python3 task.py fresh load "$n"
 if [ ! -e "c$n/sheets" ];then cp -cpR "b$n/sheets" "c$n/sheets";fi
 nice -n 10 node freshverify.mjs "$n"
 python3 - "$n" <<'PY'
import json,sys
from pathlib import Path
c=Path("c"+sys.argv[1]);b=Path("b"+sys.argv[1])
def rows(d):return {r['key']:(r['reason'],r.get('glyphs'),r.get('mask'),r.get('delta'),r.get('bottom'))for r in map(json.loads,open(d/'verified.jsonl'))}
x,y=rows(c),rows(b)
print('same',len(x),len(y),[k for k in y if y[k]!=x.get(k)][:4])
assert x==y
assert all(t['miss']==t['extra']==0 and t['old']==t['now'] for t in json.load(open(c/'validation.json')))
for p in b.glob('save*.delta'):assert p.read_bytes()==(c/p.name).read_bytes()
seeds={str(i):json.load(open(c/f'save{i}.json'))['signature'] for i in [4,14]}
print(seeds)
(b/'normalized.json').write_text(json.dumps(seeds))
PY
done
