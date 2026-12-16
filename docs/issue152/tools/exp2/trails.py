import json,hashlib,gzip,collections
for i in range(964,969):
 old=json.load(open('../probe101/live-'+str(i)+'.json'));new=json.load(gzip.open('b196/galleys/old-'+str(i)+'.gz'))
 diff=collections.Counter()
 for k,(line,digest) in enumerate(zip(new['debugTrail'],old['trailMarks'])):
  if hashlib.md5(line.encode()).hexdigest()==digest:continue
  ar=line.split(':')
  for key in [6,4,13,1,2,3,14,15,16]:
   save=ar[key]
   for t in ([1060178812,1073741823] if key==6 else range(10001)):
    ar[key]=str(t)
    if hashlib.md5(':'.join(ar).encode()).hexdigest()==digest:diff[key,save,t]+=1;break
   else:ar[key]=save;continue
   break
  else:print(i,k,line)
 print(i,len(new['debugTrail']),len(old['trailMarks']),diff)
