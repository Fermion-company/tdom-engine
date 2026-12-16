import sys,collections
def load(p):
 return dict(l.rstrip('\n').split('\t',1) for l in open(p+'.tsv') if '\t' in l)
a,b=map(load,sys.argv[1:3])
d=collections.defaultdict(list)
def fmt(v):
 if not v:return '-'
 if len(v.split(':'))==3:
  try:return bytes.fromhex(v.split(':')[2]).decode()[:120]
  except:pass
 return v[:130]
for k in sorted(a.keys()|b.keys()):
 if a.get(k)==b.get(k):continue
 typ=k.split(':')[0]
 if k.startswith('cs:r@'):typ='labels'
 if k.startswith('cs:') and not b.get(k):typ='removed'
 d[typ].append((k,fmt(a.get(k)),fmt(b.get(k))))
for k,v in d.items():
 print(k,len(v),*v[:(2 if k=='labels' else 20)],sep='\n')
