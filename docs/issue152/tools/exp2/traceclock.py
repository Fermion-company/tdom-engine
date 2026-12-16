import hashlib,json,glob,sys
from pathlib import Path
def h(v):
 return hashlib.md5(b''.join((k+'\0'+v[k]+'\0').encode() for k in sorted(v) if k!='count:286' and k not in ('cs:c_sys_hour_int','cs:c_sys_minute_int','cs:c_sys_timestamp_str'))).hexdigest()
for i in (4,14):
 base=Path('b'+sys.argv[1])
 p=sorted(base.glob('repeat-*/'+str(i)+'.json'))[-1]
 v=json.loads(p.read_bytes())
 print(i,[(k,x)for k,x in v.items() if 'c_sys_'in k and ('_int' in k or 'stamp' in k)][:8])
 print('raw',h(v),p.with_suffix('.bin').read_text(),v.get('count:285'),v.get('count:286'))
 original=json.load(open(base/('save'+str(i)+'.json')))
 print('orig',h({**v,'count:285':'21'}),original['signature'])
 print('normalized',h({k:x for k,x in v.items() if k!='count:285'}))
