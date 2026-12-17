// Copy of demo/shoot.mjs for the display fixes (Opus): its own lock holder and takes folder.
import {launch,fs,run,M,until,wait} from './base.mjs'
import {open,caret,clean} from '../setup.mjs'
import {preflight,checkFrames} from '../frame-rate.mjs'
import assert from 'node:assert/strict'
import {play} from '../demo/play.mjs'
const [num,side,dir]=process.argv.slice(2),scene=Number(num),id=scene===9?'b128':'b196'
const n=id==='b196'?101:69,marker=id==='b196'?'Mk16x1p3 ':'Mk11x1p3 '
assert(dir.startsWith(M+'/disp/takes/demo-'))
for(const group of ['profiles','projects']){
 assert(fs.existsSync(M+'/prepared/'+group+'/'+id))
 fs.mkdirSync(M+'/'+group+'/'+id,{recursive:true})
}
clean(id)
const cache=M+'/projects/'+id+'/.tex64/cache/reopen-state'
if(scene===10){assert(fs.existsSync(cache));fs.renameSync(cache,dir+'/held-state')}
const a=await launch('new',id)
const events=[],frames=[]
let t0=0,done=false,casting=false,handoff=null,cut=null,exact=null,complete=null,boot=null,last={},poller,measure,stamp
const ev=(event,fields={},at=Date.now())=>{
 const o={ms:Math.round(at-t0),event,...fields}
 events.push(o)
 if(event!=='surface'&&event!=='paper')console.log(JSON.stringify(o))
 return o
}
const save=()=>fs.writeFileSync(dir+'/raw.json',JSON.stringify({scene,side,n,id,marker,openEpochMs:t0,handoff,cut,exact,complete,boot,pre,window:geometry,events,frames}))
const receive=({data,metadata,sessionId})=>{
 a.c.send('Page.screencastFrameAck',{sessionId}).catch(()=>{})
 if(!casting)return
 const at=metadata.timestamp*1000
 const file=frames.length+'.jpg'
 fs.writeFileSync(dir+'/raw/'+file,Buffer.from(data,'base64'))
 frames.push({epoch:at,received:Date.now(),file})
}
const hostRead=n=>{
 if(window.__demoHost)return window.__demoHost.splice(0)
 let prev=''
 const items=window.__demoHost=[]
 function read(){
  requestAnimationFrame(read)
  const f=document.querySelector('#pdf-live-frame'),page=document.querySelector('.page[data-page-number="'+n+'"]'),c=page?.querySelector('canvas')
  const live=!!(document.body.classList.contains('is-live')&&f?.checkVisibility({opacityProperty:true,visibilityProperty:true}))
  const patch=document.querySelector('[data-opening-patch]'),mark=document.querySelector('[data-opening-pending]')
  const rect=e=>{const b=e?.getBoundingClientRect();return b&&[b.x,b.y,b.width,b.height].map(Math.round)}
  const o={live,phase:f?.dataset.livePhase,stage:document.body.className,number:document.querySelector('#pdf-page-input')?.value,
   viewport:[innerWidth,innerHeight],page:rect(c),buffer:c?.width,mark:!!mark&&mark.checkVisibility({opacityProperty:true,visibilityProperty:true}),markBox:rect(mark),
   seq:patch?.dataset.openingPatch,bands:patch&&Array.from(patch.children,e=>[+e.dataset.lines,+e.dataset.glyphs,rect(e)])}
  const tag=JSON.stringify(o)
  if(prev!==tag){items.push([Date.now(),o]);prev=tag}
 }
 read();return items.splice(0)
}
const liveRead=({n,marker})=>{
 if(window.__demoLive)return window.__demoLive.splice(0)
 if(!location.href.includes('embed=1'))return []
 let last='',p,dirty=true
 const items=window.__demoLive=[]
 const vis=e=>!!e?.checkVisibility({opacityProperty:true,visibilityProperty:true})
 const observer=new MutationObserver(()=>dirty=true)
 function read(){
  requestAnimationFrame(read)
  if(!p?.isConnected){
   p=document.querySelector('#pages > .page[data-page="'+n+'"]')
   if(!p)return
   observer.disconnect();observer.observe(p,{attributes:true,childList:true,subtree:true,characterData:true});dirty=true
  }
  const img=p.querySelector('img.canon'),box=p.getBoundingClientRect()
  const on=box.bottom>0&&box.top<innerHeight&&vis(p)
  const exact=!!(on&&p.classList.contains('is-final')&&img?.complete&&img.naturalWidth&&vis(img))
  const state={on,box:[box.left,box.top,box.width,box.height].map(Math.round),cls:p.className,
    exact,rev:+p.dataset.canonPresentedRev||0,prov:+p.dataset.provRev||0,src:p.dataset.canonPresentedSrc}
  let key=JSON.stringify(state)
  if(!dirty&&key===last)return
  dirty=false;last=key
  if(on&&!exact){
   let text=Array.from(p.querySelectorAll('svg text,path[data-char]')).filter(vis).map(x=>x.dataset.char||x.textContent).join('').replace(/\s/g,'')
   let k=text.indexOf(marker.trim());state.anchor=k<0?null:text.slice(k,k+45);state.length=text.length
  }
  const tag=JSON.stringify(state)
  if(tag!==window.__demoLast){items.push([Date.now(),state]);window.__demoLast=tag}
 }
 read();return items.splice(0)
}
async function poll(){
 let lastHost,lastPaper,prior='',stateAt=0,firstMatch=0
 while(!done){
  try{
   const pdf=a.pdf(),live=a.live()
   if(pdf)for(const [t,o]of await pdf.evaluate(hostRead,n)){
    ev('surface',o,t)
    if(o.mark!==!!lastHost?.mark)ev(o.mark?'markOn':'markOff',{box:o.markBox},t)
    if(o.seq!=null&&o.seq!==lastHost?.seq)ev('patch',{seq:o.seq,bands:o.bands},t)
    if(o.seq==null&&lastHost?.seq!=null)ev('patchOff',{},t)
    if(o.live&&!handoff){handoff=t-t0;cut=handoff+3000;ev('live',{},t)}
    lastHost=o
   }
   if(live?.url().includes('embed=1'))for(const [t,o] of await live.evaluate(liveRead,{n,marker})){
     ev('paper',o,t);lastPaper={...o,ms:t-t0}
   }
   if(Date.now()-stateAt>=90){
    stateAt=Date.now()
    const s=await a.status()
    if(s){
     const j={rev:s.srcRev,canonical:s.canonical?.rev,cid:s.canonical?.id,run:s.canonical?.runningRev,pages:s.residentPages,busy:s.busy,phase:s.progress?.phase,outcome:s.reopenOutcome}
     if(JSON.stringify(j)!==prior){ev('engine',j);prior=JSON.stringify(j)}
     if(!boot&&['boot','typeset'].includes(j.phase))boot=ev('boot',{phase:j.phase}).ms
     last=j
    }
   }
   if(handoff&&lastHost?.live&&lastPaper?.on&&lastPaper.exact&&last.rev&&last.canonical===last.rev&&lastPaper.rev===last.rev){
     if(!exact||exact.rev!==last.rev)exact=ev('exact',{rev:last.rev,src:lastPaper.src,paintMs:Math.max(handoff,lastPaper.ms)})
     if(!last.busy&&!last.run&&Date.now()-t0>handoff+3050){complete=ev('complete',{rev:last.rev});break}
   }
   if(handoff&&lastHost?.live&&last.rev&&last.canonical===last.rev&&!last.busy&&!last.run){
     if(!firstMatch)firstMatch=Date.now()
     if(Date.now()-firstMatch>9500){complete=ev('complete',{rev:last.rev,unconfirmed:true});break}
   }else firstMatch=0
  }catch(err){if(!String(err).includes('destroyed')&&!String(err).includes('detached'))console.log('poll error',String(err).slice(0,95))}
  await wait(36)
 }
}
let geometry,pre
async function stop(){
 if(!casting)return
 casting=false;await a.c.send('Page.stopScreencast');a.c.off('Page.screencastFrame',receive)
 ev('cameraStopped',{lengthMs:cut,frames:frames.length});save()
}
try{
 pre=await preflight(a);assert(Object.values(pre).every(s=>Math.min(s.first,s.second)>=50),'preflight rAF<50');await wait(380)
 geometry=await a.p.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio,document.visibilityState])
 assert.deepEqual(geometry.slice(0,3),[1600,1000,2])
 fs.mkdirSync(dir+'/raw')
 a.c.on('Page.screencastFrame',receive);casting=true
 await a.c.send('Page.startScreencast',{format:'jpeg',quality:95,maxWidth:3200,maxHeight:2000,everyNthFrame:1})
 await until(()=>frames.length,5000,20,'no frames')
 t0=Date.now();await open(a,ev)
 poller=poll()
 await caret(a,ev,marker)
 const box=await a.p.evaluate(()=>{const e=Array.from(document.querySelectorAll('iframe')).find(f=>f.src.includes('pdf-viewer.html')),b=e?.getBoundingClientRect();return b&&[b.x,b.y,b.width,b.height]})
 ev('pdfPosition',{box})
 await play({a,scene,ev,marker,t0,boot:()=>boot})
 await until(()=>handoff,120000,25,'no live handoff')
 measure=checkFrames(a.p,a.live()).then(x=>{ev('handoffFps',x);return x}).catch(()=>{ev('handoffFpsBelow50');return null})
 await wait(Math.max(0,t0+cut+90-Date.now()));await stop()
 const rate=await measure
 const good=obj=>obj&&Object.values(obj).every(s=>Math.min(s.first,s.second)>=50)
 if(good(rate))ev('fps',rate)
 else {
   // Keep the overloaded transition uncut. The preflight was before open.
   // Also check a stable 2 s interval in the real embedded viewer.
   const idle=await checkFrames(a.p,a.live())
   ev('fps',idle)
   assert(good(idle),'rAF<50')
 }
 assert(good(pre),'preflight rAF<50')
 await until(()=>complete,132000,80,'no canonical completion')
 assert(frames.length>4);save()
}finally{
 done=true;await stop().catch(()=>{});if(t0)save()
 await a.close()
}
