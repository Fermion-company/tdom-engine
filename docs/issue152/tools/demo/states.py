from scan import *
from PIL import ImageFont
def analyze(tag,review=True):
 d,j=take(tag)
 if not (d/'signals.json').exists():scan(tag)
 snaps=json.loads((d/'signals.json').read_text())
 t=j['handoff']
 filtered=[r for r in snaps if r['at']>=t-40]
 assert filtered
 region=[r for r in snaps if r['at']>1100]
 picks=[region[0]]+[r for r in region[1:]if r['diff']>50 or r['total']>230]
 ev=[e for e in j['events'] if e['event']in ('markOn','markOff','patch','patchOff')]
 dots=[{'at':r['at'],'red':r['red'],'video':r['frame'],'file':r['file']} for r in snaps if r.get('redChange')]
 active=next((s for s in snaps if s['at']>=t-40 and s['total']>500),None)
 boxes=[];ink=True
 for r in region:
  if r['ink']<4200 and ink:
   boxes.append({'start':r['at'],'fromFile':r['file']});ink=False
  if r['ink']>=4200 and not ink:
   boxes[-1].update(end=r['at'],untilFile=r['file'],duration=round(r['at']-boxes[-1]['start'],3));ink=True
 for b in boxes:b['frames']=[k for k,v in timeline(j)[1].items() if b['start']<=v['epoch']-j['openEpochMs']+.008<b.get('end',j['cut'])-.01]
 result={'blank':boxes,'dot':dots,'picks':picks,'cross':active}
 (d/'states.json').write_text(json.dumps(result,indent=2))
 if review:
  summary(tag,j,result)
  if len(picks)>14:picks=picks[:8]+picks[-6:]
  montage([(tag,x['at']+.01)for x in picks],box=(1820,1035,2470,1155) if j['scene']!=6 else (1820,905,2470,1150),out=d/'proof.jpg')
 return result
def summary(tag,j,u):
 print(tag,j['handoff'],j['exact'] and j['exact'].get('paintMs'),j['complete'] and j['complete'].get('ms'))
 print('dots',[(round(q['at']),int(q['red']))for q in u['dot']])
 print('index',[(s['file'][:-4],round(s['at']),s['body']) for s in u['picks']][:18])
 print('blank',[(s['start'],s.get('duration'))for s in u['blank']])
if __name__=='__main__':
 for tag in sys.argv[1:]:
  d,j=take(tag)
  if (d/'proof.jpg').exists():summary(tag,j,json.loads((d/'states.json').read_text()))
  else:analyze(tag)
