import json,sys
d=json.load(open(sys.argv[1]))
for e in d['events']:
  if e['event']=='host' and 'surface' in e:
    s=e['surface'];p=s.get('patch');print(e['ms'],'surface',s.get('seq'),s.get('pending'),p and (p['page'],len(p['rows']),[(r['x'],r['y'],r['width'],r['height'],r.get('delta'),len(r['glyphs']),len(r['paths'])) for r in p['rows']]),s.get('size'));continue
  if e['event']=='host' and 'msg' in e: print(e['ms'],'msg',e['msg']);continue
  if e['event']=='host': print(e['ms'],'host',{k:v for k,v in e.items() if k in('cls','zoom','page','canvas','cw','ch','frameVis','patch','bands')});continue
  if e['event']=='live' and 'trace' in e: print(e['ms'],'trace',e['trace']);continue
  print(e['ms'],e['event'],str({k:v for k,v in e.items() if k not in ('ms','event')})[:400])
