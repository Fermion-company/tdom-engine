from scan import *
def brief(tag):
 d,j=take(tag)
 ev=j['events']
 if not (d/'signals.json').exists():scan(tag)
 data=json.loads((d/'signals.json').read_text())
 print(tag, 'open',j['boot'],'live',j['handoff'],'exact',j['exact'] and j['exact'].get('paintMs'),'done',j['complete'] and j['complete']['ms'])
 print('action',[(e['ms'],e.get('text',e.get('key',e['event']))[:5])for e in ev if 'targetMs'in e][:4], [e.get('summary',[None])[0] for e in ev if e['event']=='edited'])
 print('host',[(e['ms'],[b[:2]for b in e['bands']])for e in ev if e['event']=='patch'])
 print('paper',[(e['ms'],str(e.get('anchor',''))[:17],e['rev'],e['exact']) for e in ev if e['event']=='paper' and e.get('on')][-5:])
 print('ink',[(r['file'][:-4],round(r['at']),r['frame'],r['body'],r['diff'])for r in data if r['at']>1100 and (r.get('diff',0)>90 or r.get('total',0)>500)][:16])
 print('dot',[(round(r['at']),r.get('frame'))for r in data if r.get('redChange')])
if __name__=='__main__':
 for t in sys.argv[1:]:brief(t)
