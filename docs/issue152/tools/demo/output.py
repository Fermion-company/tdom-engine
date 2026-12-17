from states import *
from registration import run as align
from pathlib import Path
from datetime import datetime
captions={1:'日本語変換と通常表示への交代（場面12を兼ねる）',2:'読み込み開始後に入力',3:'太字と強調の命令を1字ずつ入力',4:'文中数式を入力',5:'Enter 2回で分割、Backspace 2回で再結合して追記',6:'同一ページの第3段落→第2段落→第3段落',7:'長い文の貼り付けと範囲削除',8:'挿入・取り消し・やり直し',9:'128ページで日本語変換',10:'保存点なしで日本語変換'}
def read(path):return json.loads(Path(path).read_text())
def export(tag):
 d,j=take(tag)
 scene=j['scene']
 g=read(d/'guard.json')
 assert g['valid'] and g['host'].startswith({'A':'9307e6ed','B':'35926b82'}[j['side']]) and g['engine'].startswith({'A':'5778e73','B':'2b10293'}[j['side']])
 events=sorted(j['events'],key=lambda x:x['ms'])
 def by(event):return [e for e in events if e['event']==event]
 n,m=timeline(j)
 st=read(d/'states.json')
 raw=read(d/'signals.json')
 inputs=[e for e in events if 'targetMs' in e]
 pts=[dict(frame=k,ptsMs=round(k*1000/30,3),raw=int(v['file'][:-4]),sourceMs=round(v['epoch']-j['openEpochMs'],3)) for k,v in m.items()]
 def seen(file):
  capture=next(v for v in raw if v['file']==file)
  num=next((k for k,v in m.items() if v['epoch']>=j['openEpochMs']+capture['at']-.01),None)
  return dict(rawFrame=int(file[:-4]),ms=capture['at'],mp4Frame=num,mp4Ms=round(num*1000/30,3)if num is not None else None,selected=capture['frame'] is not None)
 visible=[]
 for num,what,start in read('takes/marks.json')[tag]:
  s=seen(str(num)+'.jpg')
  s.update(what=what,inputIndex=start,inputMs=inputs[start]['ms'],delayMs=round(s['ms']-inputs[start]['ms'],2))
  visible.append(s)
 marks=[dict(**seen(s['file']),on=s['red'])for s in st['dot']]
 selectedAt=[]
 changes=dict(m)
 for k in range(n):
  if k in changes:current=changes[k]['epoch']-j['openEpochMs']
  selectedAt.append(round(current,2))
 blank=[dict(startMs=b['start'],endMs=b['end'],durationMs=b['duration'],sourceFrame=int(b['fromFile'][:-4]),
    mp4Frames=[k for k in range(n) if b['start']<=selectedAt[k]<b['end']]) for b in st['blank']]
 for a in visible+marks:
  assert a['mp4Frame'] is not None
  k=a['mp4Frame']
  a['presentedRawFrame']=int(m[k]['file'][:-4])
  a['presentedSourceMs']=selectedAt[k]
  a['mp4DelayMs']=round(a['mp4Ms']-a['inputMs'],3) if 'inputMs'in a else None
 first=visible[0]
 xr,yr,(dx,dy,e,e0)=align(tag)
 shift=dict(before=int(xr[:-4]),after=int(yr[:-4]),headingInRawPixels=[1840,721,2200,789],dx=dx,dy=dy,errorAfter=e,errorBefore=e0)
 early=[a for a in visible if a['ms']<j['handoff']-80]
 status=next((e['outcome'] for e in by('engine')[::-1] if e.get('outcome')),None)
 presented=j['exact']
 complete=j['complete']
 initial=by('open')[0];initial['observedMs']=initial['ms'];initial['ms']=0
 assert 0<=initial['observedMs']<=5 and complete and inputs
 latest=complete['rev']
 canonical=next((e for e in by('engine') if e['canonical']==latest),None)
 ready=next((e for e in by('engine') if e['rev']==latest and e['canonical']==latest and not e['busy'] and not e['run']),complete)
 host=by('surface')
 page=next((e for e in host if e.get('buffer') and e.get('page') and e['page'][1]<500),None)
 assert j['window'][:3]==[1600,1000,2] and page and abs(page['page'][1])<300,(tag,page)
 assert all(min(s['first'],s['second'])>=50 for s in j['pre'].values())
 media=read(d/'media.json') if (d/'media.json').exists() else None
 if media:assert media['framesDecoded']==n
 meta=dict(scene=scene,alsoScene=12 if scene==1 else None,title=captions[scene],side=j['side'],movie=tag+'.mp4',bookPages=int(j['id'][1:]),page=j['n'],stateRemoved=scene==10,
  timeUnit='ms from open. Frame numbers are zero based.',open=0,openedAtEpochMs=j['openEpochMs'],
  editorMs=by('editor')[0]['ms'],bootDetectedMs=j['boot'],inputs=inputs,
  firstVisible=first,visible=visible,headingDisplacement=shift,changesBeforeOrdinary=early,provisionalFirstMs=early[0]['ms']if early and by('patch')else None,lastPreviewOutcome=status,previewDom=by('patch'),previewOff=by('patchOff'),
  redDot=marks,redDotDom=sorted(by('markOn')+by('markOff'),key=lambda x:x['ms']),blank=blank,
  ordinarySwitchMs=j['handoff'],ordinaryFirstPaintMs=next((q['at'] for q in raw if q['at']>=j['handoff']-40 and q['ink']>4200 and q.get('total',0)>500),None),
  stopMs=j['cut'],canonicalPdfDetectedMs=canonical and canonical['ms'],canonicalPageMs=presented and presented['paintMs'],
  canonicalPage=presented,processingCompleteMs=ready['ms'],finalRev=latest,completedObservation=complete,
  frameRate=dict(preflight=j['pre'],handoff=by('handoffFps')or by('handoffFpsBelow50')or by('fps'),checked=by('fps')),
  conditions=g,window=dict(target='Electron firstWindow CDP Page.startScreencast',viewport=j['window'],rect=by('pdfPosition')[0],paper=page),media=media,
  rawTake=d.name,events=events,timeline=pts)
 Path(tag+'.json').write_text(json.dumps(meta,ensure_ascii=False,indent=2)+'\n')
 return meta
def pair(i):
 a,b=[export(str(i)+'-'+v)for v in 'AB']
 assert all(a['conditions']['before'][z]==b['conditions']['before'][z]for z in ('lid','power'))
 def ops(x):return [{k:v for k,v in row.items()if k not in ('targetMs','ms','ack')}for row in x['inputs']]
 assert ops(a)==ops(b)
 assert a['window']['rect']['box']==b['window']['rect']['box'] and a['window']['paper']['page']==b['window']['paper']['page']
 drift=max(abs(r['ms']-s['ms'])for r,s in zip(a['inputs'],b['inputs']))
 for x in [a,b]:
  print(x['movie'],x['firstVisible']['delayMs'],x['ordinarySwitchMs'],x['canonicalPageMs'],x['processingCompleteMs'],'drift',drift,x['window']['paper']['page'])
 return a,b,drift
if __name__=='__main__':
 for num in sys.argv[1:]:pair(int(num))
