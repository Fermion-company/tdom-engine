from pathlib import Path
import hashlib,sys,time,collections,os,json
X=Path(__file__).resolve().parent
def snapshot(p):
 r={}
 bulk={}
 with open(X/(p+'.tsv'),'rb') as fp:
    for line in fp:
       k,v=line[:-1].split(b'\t',1)
       if k.startswith((b'uccode:',b'lccode:')):
          bulk.setdefault(k[:2],hashlib.sha256()).update(line)
       else:
          assert k not in r
          r[k]=v
 for k,v in bulk.items():r[b'table:'+k]=v.hexdigest().encode()
 return r
def diff(a,b):
 return [(k,b.get(k,b'-')) for k in sorted(a.keys()|b.keys()) if a.get(k)!=b.get(k)]
def listing(x):
 print(len(x),dict(collections.Counter(k.split(b':')[0].decode() for k,v in x)))
 for k,v in x:
    cat,idx=k.decode().split(':',1)
    if cat=='cs':
       ix=bytes.fromhex(idx).decode(errors='replace')
       if ix.startswith(('r@','@newlabel','g__','__','b@','l__','U/','JY3/','JT3/','TU/','TS1/','OT1/','OML/','OMS/','OMX/','T1/')):continue
       print('cs',ix[:38],v.split(b':')[0].decode(),len(v))
    elif cat=='font' and idx.isdigit():continue
    else:print(k.decode(),(bytes.fromhex(v.decode()) if cat=='param' else v)[:64])
if __name__=='__main__':
 a=snapshot('save0')
 t=time.perf_counter()
 b=snapshot('save964')
 u=time.perf_counter()
 d=diff(a,b)
 assert not any(k.startswith(b'table:') for k,v in d)
 out=b''.join(k+b'\t'+v+b'\n' for k,v in d)
 with open(X/'delta.tsv','wb') as fp:
    fp.write(out);fp.flush();os.fsync(fp.fileno())
 z=time.perf_counter()
 rec={'parseMs':(u-t)*1000,'diffSyncMs':(z-u)*1000,'bytes':len(out),'hash':hashlib.sha256(out).hexdigest(),'singlePointMs':json.loads((X/'save964.json').read_text())['total']+(z-t)*1000}
 (X/'cost.json').write_text(json.dumps(rec,indent=1))
 print(rec)
 listing(d)
