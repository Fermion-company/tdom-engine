from scan import *
import subprocess as sp,hashlib,time
def command(args):
 return sp.run(args,check=True,stdout=sp.PIPE).stdout
def encode(tag,verify=True):
 start=time.monotonic()
 assert Path(tag+'.take').exists()
 d,j=take(tag)
 g=json.load(open(d/'guard.json'))
 assert g['valid'] and g['sleep']==[] and g['load1']<8 and j['window'][:3]==[1600,1000,2]
 assert j['cut']==j['handoff']+3000
 n,m=timeline(j)
 indices=list(m)
 lines=['ffconcat version 1.0']
 for first,last in zip(indices,indices[1:]+[n]):
  lines.extend(['file raw/'+m[first]['file'],'option framerate 30',f'duration {(last-first)/30:.9f}'])
 lines.extend(['file raw/'+m[indices[-1]]['file'],'option framerate 30'])
 (d/'timeline.ffconcat').write_text('\n'.join(lines)+'\n')
 out=Path(tag+'.mp4')
 ff=['ffmpeg','-loglevel','error','-nostdin','-xerror','-threads','2','-filter_threads','2']
 if not out.exists():
  tmp=d/'encode.mp4'
  sp.run(ff+['-y','-f','concat','-safe','0','-i',str(d/'timeline.ffconcat'),'-an','-vf','scale=iw:ih:in_range=full:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p,fps=30','-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709','-fps_mode','cfr','-frames:v',str(n),'-c:v','h264_videotoolbox','-q:v','80','-profile:v','high','-g','60','-allow_sw','0','-movflags','+faststart',str(tmp)],check=True)
  tmp.rename(out)
 encoded=time.monotonic()
 print(tag,'encode',round(encoded-start,2),flush=True)
 if not verify:return
 probe=json.loads(command(['ffprobe','-v','error','-show_entries','stream=codec_name,width,height,avg_frame_rate,r_frame_rate,nb_frames,duration,pix_fmt:packet=pts_time,duration_time','-of','json',str(out)]))
 assert len(probe['streams'])==1
 meta=probe['streams'][0]
 assert (meta['codec_name'],meta['width'],meta['height'],meta['r_frame_rate'],meta['avg_frame_rate'],int(meta['nb_frames']))==('h264',3200,2000,'30/1','30/1',n),(d,meta,n)
 pts=sorted(float(t['pts_time']) for t in probe['packets'])
 err=max(abs(i/30-v)for i,v in enumerate(pts))
 assert len(pts)==n and err<1e-6 and abs(float(meta['duration'])-j['cut']/1000)<.03334
 if not (d/'signals.json').exists():scan(tag)
 refs=(d/'tiny.bin').read_bytes()
 assert len(refs)==len(indices)*16000
 # Decode the whole video, compare each frame with the CDP frame at its wall-clock timestamp.
 proc=sp.Popen(ff+['-hwaccel','videotoolbox','-i',str(out),'-vf','scale=160:100:flags=area,format=gray','-pix_fmt','gray','-f','rawvideo','-'],stdout=sp.PIPE)
 refImages=[]
 for i in range(len(indices)):
  refImages.append(Image.frombytes('L',(160,100),refs[i*16000:(i+1)*16000]))
 def score(a,b):return ImageStat.Stat(ImageChops.difference(a,b)).mean[0]
 errors=[];nearer=[];k=0
 for i in range(n):
  frame=Image.frombytes('L',(160,100),proc.stdout.read(16000))
  if k+1<len(indices) and indices[k+1]==i:k+=1
  e=score(frame,refImages[k]);errors.append(e)
  if i==indices[k] or (k+1<len(indices) and indices[k+1]==i+1):
   for alt in (k-1,k+1):
    if 0<=alt<len(indices) and score(frame,refImages[alt])+.5<e:nearer.append(i)
 assert not proc.stdout.read() and proc.wait()==0
 assert k+1==len(indices)
 sourceLags=[i/30*1000-(v['epoch']-j['openEpochMs'])for i,v in m.items() if i>0]
 assert min(sourceLags)>=-.001 and max(sourceLags)<33.334
 result=dict(**meta,framesDecoded=n,originals=len(j['frames']),selected=len(indices),maxPtsErrorSeconds=err,
   maxThumbnailError=round(max(errors),4),meanThumbnailError=round(statistics.mean(errors),4),closerToAdjacent=nearer,
   maxSampleLagMs=round(max(sourceLags),3),endDifferenceMs=round(1000*n/30-j['cut'],3),
   bytes=out.stat().st_size,sha256=hashlib.sha256(out.read_bytes()).hexdigest())
 (d/'media.json').write_text(json.dumps(result,indent=2))
 print(tag,'QA',round(time.monotonic()-encoded,2),result,flush=True)
if __name__=='__main__':
 for tag in sys.argv[1:] or sorted(s.stem for s in Path('.').glob('*.take')):
  if not (take(tag)[0]/'media.json').exists():encode(tag,not bool(os.getenv('ONLY_ENCODE')))
