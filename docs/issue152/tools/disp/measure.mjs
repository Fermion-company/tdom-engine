// Thickness / furniture / switch diagnostics on the real app (B).
// node disp/measure.mjs <zoom 92|150> <outdir> [scene]
import {launch,fs,M,until,wait} from './base.mjs'
import {open,clean,caret} from '../setup.mjs'
import {preflight} from '../frame-rate.mjs'
import assert from 'node:assert/strict'
import {play} from '../demo/play.mjs'
const [zoomArg,dir,sceneArg]=process.argv.slice(2),zoom=Number(zoomArg),scene=sceneArg||'end'
const id=sceneArg==='9'?'b128':'b196',n=id==='b196'?101:69,marker=id==='b196'?'Mk16x1p3 ':'Mk11x1p3 '
assert(dir.startsWith(M+'/disp/runs/'))
fs.mkdirSync(dir,{recursive:true})
clean(id)
const a=await launch('new',id)
const events=[];let t0=0,done=false
const ev=(event,f={},at=Date.now())=>{const o={ms:at-t0,event,...f};events.push(o);if(!['live','host'].includes(event))console.log(JSON.stringify(o).slice(0,300));return o}
const save=()=>fs.writeFileSync(dir+'/run.json',JSON.stringify({zoom,scene,t0,events},null,0))
const shot=async(name)=>{const at=Date.now();const {data}=await a.c.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(dir+'/'+name+'.png',Buffer.from(data,'base64'));ev('shot',{name,took:Date.now()-at},at);return at}
const hostHook=(N)=>{
 if(window.__disp)return window.__disp.splice(0)
 const out=window.__disp=[];let prev=''
 addEventListener('message',e=>{const d=e.data;if(d?.source==='tdom-embed'&&d.action!=='opening-patch')out.push([Date.now(),{msg:d.action}]);if(d?.action==='opening-patch')out.push([Date.now(),{surface:d.surface}])})
 function tick(){requestAnimationFrame(tick)
  const page=document.querySelector('.page[data-page-number="'+N+'"]'),c=page?.querySelector('canvas'),f=document.querySelector('#pdf-live-frame')
  const r=e=>{const b=e?.getBoundingClientRect();return b&&[b.x,b.y,b.width,b.height].map(v=>Math.round(v*100)/100)}
  const patch=document.querySelector('[data-opening-patch]')
  const o={cls:document.body.className,zoom:document.querySelector('#pdf-zoom-label')?.textContent,page:r(page),canvas:r(c),cw:c?.width,ch:c?.height,frame:r(f),
   frameVis:!!f?.checkVisibility({opacityProperty:true,visibilityProperty:true}),patch:patch?.dataset.openingPatch,bands:patch&&[...patch.children].map(b=>[b.width,b.height,b.style.left,b.style.top,b.style.width,b.style.height,b.dataset.text])}
  const k=JSON.stringify(o);if(k!==prev){prev=k;out.push([Date.now(),o])}}
 tick();return out.splice(0)}
const liveHook=(N)=>{
 if(window.__disp)return window.__disp.splice(0)
 const out=window.__disp=[];let prev=''
 globalThis.__tdomStageTrace=globalThis.__tdomStageTrace||[]
 let seen=0
 function tick(){requestAnimationFrame(tick)
  const p=document.querySelector('#pages > .page[data-page="'+N+'"]')
  const tr=globalThis.__tdomStageTrace;const fresh=tr.slice(seen).filter(x=>x.page==null||x.page===N);seen=tr.length
  for(const x of fresh)out.push([x.at,{trace:x}])
  if(!p){const k='nopage';if(k!==prev){prev=k;out.push([Date.now(),{page:null}])}return}
  const b=p.getBoundingClientRect()
  const kids=[...p.children].map(c=>c.tagName.toLowerCase()+(c.className?.baseVal??c.className?'.'+String(c.className?.baseVal??c.className).split(' ').join('.'):'')+(c.hidden?'[hidden]':'')+(c.tagName==='IMG'?'['+(c.complete&&c.naturalWidth?'ok':'pending')+']':''))
  const svg=p.querySelector(':scope > svg')
  const o={cls:p.className,box:[b.x,b.y,b.width,b.height].map(v=>Math.round(v*100)/100),kids,texts:svg?svg.querySelectorAll('text').length:0,
   pending:svg?svg.querySelectorAll('text[data-font-pending]').length:0,folio:!!p.querySelector('[data-hf-slot]'),rev:p.dataset.canonPresentedRev,prov:p.dataset.provRev,hfu:p.provisionalDl?.hfUnknown,hfs:p.provisionalDl?.hfSince,
   style:p.getAttribute('style')?.slice(0,200)}
  const k=JSON.stringify(o);if(k!==prev){prev=k;out.push([Date.now(),o])}}
 tick();return out.splice(0)}
let live=false,handoff=0,patched=0,exact=null
async function poll(){
 while(!done){
  try{
   const pdf=a.pdf()
   if(pdf)for(const [t,o] of await pdf.evaluate(hostHook,n)){
    ev('host',o,t)
    if(o.surface&&o.surface.patch&&!o.surface.pending)patched=patched||t
    if(o.cls?.includes('is-live')&&!o.cls.includes('is-live-pending')&&!handoff){handoff=t;ev('handoff',{},t)}
   }
   const lf=a.live()
   if(lf?.url().includes('embed=1'))for(const [t,o] of await lf.evaluate(liveHook,n))ev('live',o,t)
  }catch(e){if(!/destroyed|detached|context/.test(String(e)))console.log('poll',String(e).slice(0,120))}
  await wait(30)
 }
}
try{
 const pre=await preflight(a);ev('preflight',pre)
 assert(Object.values(pre).every(s=>Math.min(s.first,s.second)>=50),'preflight rAF<50')
 t0=Date.now();ev('open')
 await open(a,ev)
 const poller=poll()
 if(scene!=='end'){
  await caret(a,ev,marker)
  await play({a,scene:Number(scene),ev,marker,t0,boot:()=>true})
 }else{
 await a.p.evaluate(()=>{const tab=document.querySelector('.editor-group[data-editor-group="primary"] .editor-tab');tab?.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));tab?.click()})
 const pos=await a.p.evaluate(marker=>{
  const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))
  const m=ed.getModel(),v=m.getValue(),loc=v.indexOf(marker),end=v.indexOf('\n',loc)
  const pos=m.getPositionAt(end)
  ed.updateOptions({wordWrap:'on',fontSize:15,lineHeight:24,minimap:{enabled:false}})
  ed.setPosition(pos);ed.revealPositionInCenter(pos,1);ed.focus();return [pos,v.slice(end-12,end)]},marker)
 ev('cursor',{pos})
 await until(()=>a.pdf(),8000,40,'pdf')
 await a.p.evaluate(()=>document.querySelector('#synctex-button')?.click())
 await a.p.evaluate(()=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))?.focus())
 await until(()=>a.pdf().evaluate(n=>{const c=document.querySelector('.page[data-page-number="'+n+'"] canvas');return c&&c.width>100&&document.querySelector('#pdf-page-input')?.value===String(n)},n),15000,40,'page')
 if(zoom!==92){
  const target=zoom/100
  for(let i=0;i<20;i++){
   // (the canvas, not the page box: its 9 px border made 150 read as 148)
   const cur=await a.pdf().evaluate(n=>{const c=document.querySelector('.page[data-page-number="'+n+'"] canvas');return c.getBoundingClientRect().width/(595.276*96/72)},n)
   const f=target/cur;ev('zoomStep',{cur,f})
   if(Math.abs(f-1)<0.004)break
   const dy=-Math.log(Math.min(1.06,Math.max(0.94,f)))/0.01
   await a.pdf().evaluate(dy=>{const s=document.querySelector('#pdf-scroll');const b=s.getBoundingClientRect();s.dispatchEvent(new WheelEvent('wheel',{deltaY:dy,ctrlKey:true,cancelable:true,bubbles:true,clientX:b.x+b.width/2,clientY:b.y+b.height/2}))},dy)
   await wait(450)
  }
  await a.p.evaluate(()=>document.querySelector('#synctex-button')?.click())
  // (the SyncTeX mark fades over 2.4 s, pdf-viewer.css: O was shot through it)
  await wait(3000)
  await a.p.evaluate(()=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))?.focus())
 }
 await until(()=>a.pdf().evaluate(n=>{const v=document.querySelector('.page[data-page-number="'+n+'"]');return v&&v.querySelector('canvas')&&v.dataset.loaded==='true'},n).catch(()=>false),8000,40,'rendered').catch(()=>ev('renderUnsure'))
 await wait(500)
 await shot('O')
 ev('type',{text:'訳注'});await a.c.send('Input.insertText',{text:'訳注'})
 }
 await until(()=>patched,20000,20,'no patch').catch(()=>ev('noPatch'))
 await wait(400)
 if(patched)await shot('P')
 await until(()=>handoff,120000,25,'no live handoff')
 // a few frames right at and after the switch
 for(const d of [0,150,400,1500]){await wait(Math.max(0,handoff+d-Date.now()));await shot('N'+d)}
 // sample the folio until the canonical page shows
 const end=Date.now()+60000
 let k=0
 while(Date.now()<end){
  const st=await a.status()
  const okExact=await a.live()?.evaluate((n)=>{const p=document.querySelector('#pages > .page[data-page="'+n+'"]'),img=p?.querySelector('img.canon');return !!(p?.classList.contains('is-final')&&img?.complete&&img.naturalWidth)},n).catch(()=>false)
  if(k++%4===0)await shot('F'+String(Date.now()-t0).padStart(6,'0'))
  if(okExact&&st&&st.canonical?.rev===st.srcRev&&!st.busy){exact=ev('exact',{rev:st.srcRev});break}
  await wait(250)
 }
 await wait(800);await shot('C')
 save()
}finally{done=true;save();await a.close()}
