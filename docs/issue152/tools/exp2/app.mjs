import {launch,fs,M,wait,until} from '../base.mjs'
import {open,caret,type,clean} from '../setup.mjs'
import {preflight,checkFrames} from '../frame-rate.mjs'
const [mode='now',id='b196']=process.argv.slice(2)
const n=id==='b196'?101:69,marker=id==='b196'?'Mk16x1p3 ':'Mk11x1p3 '
for(const group of ['profiles','projects'])fs.mkdirSync(M+'/'+group+'/'+id,{recursive:true})
clean(id)
const a=await launch('new',id)
let start=Date.now()
const ev=(kind,data={})=>{const e={ms:Date.now()-start,kind,...data};console.log(JSON.stringify(e));return e}
const inspect=async()=>{
 const status=await a.status().catch(()=>null)
 const surface=await a.pdf()?.evaluate(n=>{
   const patch=document.querySelector('[data-opening-patch]'),frame=document.querySelector('#pdf-live-frame'),el=document.querySelector('.page[data-page-number="'+n+'"]')
   const b=patch?.getBoundingClientRect(),c=el?.querySelector('canvas')
   return {state:document.body.className,live:frame?.dataset.livePhase,seq:patch?.dataset.openingPatch,
    pending:!!document.querySelector('[data-opening-pending]'),page:document.getElementById('pdf-page-input')?.value,
    y:Math.round(b?.y??-1),bands:patch?.childElementCount,lines:patch?.firstChild?.dataset.lines,glyphs:patch?.firstChild?.dataset.glyphs,canvas:c?.width,px:c?.height,
    shown:patch?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})}
 },n).catch(()=>null)
 return {outcome:status?.reopenOutcome,progress:status?.progress?.phase,rev:status?.srcRev,canonical:status?.canonical?.rev,busy:status?.busy,pages:status?.residentPages,...surface}
}
let last,done
async function poll(){
 while(!done){
   let v=await inspect()
   if(JSON.stringify(v)!==JSON.stringify(last)){ev('surface',v);last=v}
   await wait(85)
 }
}
try{
 await preflight(a)
 await wait(350)
 start=Date.now()
 await open(a,ev)
 poll().catch(e=>console.log('poll',e.message))
 if(mode==='boot'||mode==='mixed')await until(()=>['boot','typeset'].includes(last?.progress),45000,15,'no boot')
 await caret(a,ev,marker)
 if(mode==='series'){
  ev('ime')
  for(const text of ['やく','訳注']){await a.c.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});await wait(130)}
  await a.c.send('Input.insertText',{text:'訳注'})
  ev('confirmed')
 }else await type(a,ev,'訳注')
 const end=Date.now()+13000
 await until(()=>last?.seq||Date.now()>end||last?.outcome&&!['unchanged','placed'].includes(last.outcome.result),16000,50)
 ev('first',last)
 if(last?.seq && mode==='series'){
   const change=async(ins,ms=1100)=>{
    ev('change',{ins})
    await a.p.evaluate(({marker,ins})=>{
      const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')),m=ed.getModel()
      const at=m.getValue().indexOf(marker)+marker.length,b=m.getValue().indexOf('これは',at)
      const p=m.getPositionAt(at),q=m.getPositionAt(b)
      ed.pushUndoStop()
      ed.executeEdits('keyboard',[{range:new window.monaco.Range(p.lineNumber,p.column,q.lineNumber,q.column),text:ins}])
      ed.pushUndoStop()
    },{marker,ins})
    await wait(ms)
   }
   for(const s of ['\\text','\\textbf{追記}','\\emph{New}','$x^2$','\n\n','追記'.repeat(25),'訳注','','新しい文'])await change(s)
   for(const action of ['undo','redo']){
     ev(action);await a.p.evaluate(action=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')).trigger('keyboard',action,null),action)
     await wait(900)
   }
 }
 if(last?.seq && mode==='mixed'){
   const edit=async(action,ms=1100)=>{
    ev('step',{action})
    await a.p.evaluate(({marker,action})=>{
     const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')),m=ed.getModel()
     const text=m.getValue()
     const at=text.indexOf(marker)+marker.length
     const b=text.indexOf('これは',at)
     const near=marker.replace('p3 ','p2 ')
     const other=text.indexOf(near)+near.length
     const here=action==='other'?other:at
     const end=action==='other'?here:action==='delete'?b+53:b
     const d={other:'追記',display:'\\[x^2\\]',equation:'$x^2$',delete:'',split:'訳注\n\n',combine:'訳注',start:'訳注'}[action]
     const p=m.getPositionAt(here),q=m.getPositionAt(end)
     ed.pushUndoStop()
     ed.executeEdits('keyboard',[{range:new window.monaco.Range(p.lineNumber,p.column,q.lineNumber,q.column),text:d}])
     ed.pushUndoStop()
    },{marker,action})
    await wait(ms)
   }
   for(const action of ['equation','display','split','combine','other'])await edit(action)
   ev('undo-other')
   await a.p.evaluate(()=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')).trigger('keyboard','undo',null))
   await wait(1100)
   await edit('delete')
 }
 if(last?.seq||mode==='full'){
   await until(()=>last?.live==='active',110000,75,'handoff')
   ev('live',last)
   await checkFrames(a.p,a.live())
   await until(()=>last?.canonical&&last.canonical===last.rev&&!last.busy,120000,100,'canonical')
   ev('final',last)
 }else{await wait(2000);ev('failed',last);process.exitCode=1}
}finally{done=true;await a.close()}
