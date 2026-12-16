from delta import *
orig=snapshot('save0')
fresh=snapshot('fresh0')
print('CP0 readback')
listing(diff(orig,fresh))
del orig,fresh
old=snapshot('save964')
new=snapshot('readback')
print('point readback')
listing(diff(old,new))
def get(k):return json.loads((X/(k+'.json')).read_text())
if (X/'result.json').is_file():
 r=get('result')
 c=get('control')
 print('result',r['out']==c, r['checked'])
 print('y',r['position']==[[a['u']['blockId'],a['y']] for a in get('p101')['draw'][:13]])
 for i in range(964,969):
    a=get('live-'+str(i)); b=get('new-'+str(i))
    print(i,[k for k in a.keys()|b.keys() if a.get(k)!=b.get(k)])
    for k in ['state','labels','refs','events','trail','tdomGroupDelta','closure']:
      if a.get(k)!=b.get(k):print(k,'diff',str(a.get(k))[:134],str(b.get(k))[:134])
