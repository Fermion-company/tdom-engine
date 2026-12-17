import glob,json,sys
for file in sorted(glob.glob('../guard/exp2-app*.log'))[-int(sys.argv[1]):]:
 print(file)
 key=''
 for l in open(file):
    if l.startswith('{'):
      d=json.loads(l)
      if d['kind']=='surface':
        st=d.get('outcome',{}).get('result'),d.get('seq'),d.get('pending'),d.get('live')
        if key!=st:print(d['ms'],*st,d.get('bands'),d.get('lines'),d.get('glyphs'));key=st
      elif d['kind'] not in ('editor','syncTeX','cursor','open','first'):print(d['ms'],d['kind'],str(d.get('action',''))[:12])
