import json,sys,glob,os,statistics,collections
for f in sys.argv[1:]:
 files=glob.glob(f+'/save*.delta')
 t=[json.load(open(k[:-5]+'json'))['total'] for k in files]
 print(f,len(t),round(sum(t),2),round(statistics.median(t),2),round(max(t),2),sum(os.stat(k).st_size for k in files),sum(os.stat(k[:-5]+'json').st_size for k in files))
 print(collections.Counter(l.split(':')[0] for k in files for l in open(k)))
