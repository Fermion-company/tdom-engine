import hashlib,json,sys
from pathlib import Path
from PIL import Image, ImageDraw
from view import take
def load(p):return json.loads(Path(p).read_text())
def check(tag,all_done):
 f=load(tag+'.json')
 d,j=take(tag)
 assert f['canonicalPageMs'] and f['canonicalPage']['rev']==f['finalRev'] and not f['completedObservation'].get('unconfirmed')
 assert len(f['redDot'])%2==0
 assert all(e['on']==(i%2==0)for i,e in enumerate(f['redDot']))
 assert f['processingCompleteMs'] and f['stopMs']==f['ordinarySwitchMs']+3000
 assert f['firstVisible']==f['visible'][0] and f['open']==0
 assert all(v['ms']<=v['mp4Ms']+.01<v['ms']+33.36 for v in f['visible']+f['redDot'])
 g=f['conditions']
 assert g['sleep']==[] and g['load1']<8 and g['valid']
 for ev in ['initial','before','after']:
  assert not g[ev]['low'] and (g[ev]['power']=='AC Power' or g[ev]['pct']>=30)
 assert g['before']['lid']==g['after']['lid'] and g['before']['power']==g['after']['power']
 m=f['media']
 if all_done:assert m
 if m:
  assert not m['closerToAdjacent'] and m['maxSampleLagMs']<33.334 and 0<=m['endDifferenceMs']<33.334
  assert m['sha256']==hashlib.sha256(Path(f['movie']).read_bytes()).hexdigest()
 assert f['window']['viewport']==[1600,1000,2,'visible']
 assert f['window']['paper']['page']==[20,11,730,1032]
 assert f['headingDisplacement']['errorAfter']<f['headingDisplacement']['errorBefore']
 assert all(min(m['first'],m['second'])>=50 for m in f['frameRate']['preflight'].values())
 assert all(min(m['first'],m['second'])>=50 for e in f['frameRate']['checked'] for m in (e['window'],e['iframe']))
 e=f['frameRate']['handoff'][0]
 fr=min([min(s['first'],s['second']) for s in [e.get('window',{}),e.get('iframe',{})] if 'first' in s]or[0])
 print(tag,round(f['firstVisible']['delayMs']/1e3,3),round(f['ordinarySwitchMs']/1e3,3),f['headingDisplacement']['dx'],f['headingDisplacement']['dy'],sum(len(z['mp4Frames'])for z in f['blank']),fr,m and m['framesDecoded'])
 return f,d
if __name__=='__main__':
 tags=[f'{i}-{s}'for i in range(1,11)for s in 'AB']
 all_done='--final' in sys.argv
 if all_done:assert sorted(Path(t+'.mp4')for t in tags)==sorted(Path('.').glob('*.mp4'))
 clips=[check(t,all_done) for t in tags if all_done or Path(t+'.json').exists()]
 if all_done:
  for ix in range(2):
   group=clips[ix*10:ix*10+10]
   board=Image.new('RGB',(1200,2670),'#222')
   for y,(clip,d) in enumerate(group):
    frames=[clip['timeline'][0]['raw'],clip['firstVisible']['presentedRawFrame'],clip['timeline'][-1]['raw']]
    ImageDraw.Draw(board).text((5,267*y),clip['movie']+'   start / first change / end',fill='#fff')
    for k,fr in enumerate(frames):
     with Image.open(d/'raw'/f'{fr}.jpg')as im:
      im.draft('RGB',(400,250));im.thumbnail((400,250));board.paste(im,(400*k,267*y+17))
   board.save('takes/check'+str(ix)+'.jpg',quality=93)
