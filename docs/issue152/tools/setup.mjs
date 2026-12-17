import {fs,M,wait,log,until,run} from './base.mjs'
export const clean=(id)=>{
 for(let key of ['profiles','projects']){
 const dest=M+'/'+key+'/'+id, base=M+'/prepared/'+key+'/'+id
 if(!fs.existsSync(base)){
 fs.mkdirSync(M+'/prepared/'+key,{recursive:true})
 run('cp',['-cpR',dest,base])
 }else{
 const to=M+'/sessions/'+Date.now()+'-'+key+'-'+id
 fs.mkdirSync(M+'/sessions',{recursive:true})
 fs.renameSync(dest,to);run('cp',['-cpR',base,dest])
 }
 }
}
export async function open(a,ev){
 ev('open',{project:a.project.split('/').pop()})
 await a.open()
 await a.file()
 await until(async()=>(await a.ed())?.some(([f])=>f?.endsWith('/main.tex')),12000,35,'editor')
 ev('editor')
 await a.p.evaluate(()=>{
 const b=document.querySelector('#toggle-sidebar-button')
 if(document.querySelector('button.file-item[data-path="main.tex"]')?.getBoundingClientRect().width>0)b?.click()
 })
 if(!a.pdf())await a.p.evaluate(()=>window.tex64Bridge.postMessage({type:'openFile',path:'main.pdf'}))
}
export async function caret(a,ev,needle,offset=needle.length,jump=true){
 await a.p.evaluate(()=>{const tab=document.querySelector('.editor-group[data-editor-group="primary"] .editor-tab');tab?.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));tab?.click()})
 const pos=await a.p.evaluate(([needle,offset])=>{
 const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))
 const m=ed.getModel(),loc=m.getValue().indexOf(needle);if(loc<0)throw Error('needle')
 const pos=m.getPositionAt(loc+offset)
 ed.updateOptions({wordWrap:'on',fontSize:15,lineHeight:24,minimap:{enabled:false}})
 ed.setPosition(pos);ed.revealPositionInCenter(pos,1);ed.focus()
 return pos
 },[needle,offset])
 ev('cursor',pos)
 if(jump){
 await until(()=>a.pdf(),8000,40,'pdf')
 await a.p.evaluate(()=>document.querySelector('#synctex-button')?.click())
 ev('syncTeX')
 await a.p.evaluate(()=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))?.focus())
 }
}
export async function go(a,n,ev){
 const f=a.pdf(),box=f.locator('#pdf-page-input')
 await box.fill(''+n);await box.press('Enter');ev('goPage',{page:n})
 await a.p.evaluate(()=>window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')).focus())
}
export async function type(a,ev,str,dt=145,group=0,base=0){
 let at=Date.now(),sent=[]
 for(const [j,ch] of [...str].entries()){
 if(j)await wait(Math.max(0,at+j*dt-Date.now()))
 const key=ev('key',{ch,group,index:j+1,k:base+j+1})
 sent.push(a.p.keyboard.type(ch).then(()=>{key.ackMs=key.ms+Date.now()-emitted}))
 const emitted=Date.now()
 }
 await Promise.all(sent)
}
