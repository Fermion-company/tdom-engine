import {wait} from '../base.mjs'
import assert from 'node:assert/strict'
export async function play({a,scene,ev,marker,t0,boot}){
 const at=async(ms,event,data,fn)=>{
  await wait(Math.max(0,t0+ms-Date.now()))
  const row=ev(event,{targetMs:ms,...data})
  await fn();row.ack=Date.now()-t0
 }
 const input=(ms,text,kind='key')=>at(ms,kind,{text},()=>a.c.send('Input.insertText',{text}))
 const ime=(ms,text)=>at(ms,'composition',{text},()=>a.c.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length}))
 const select=(ms,p,pos,len=0)=>at(ms,'selection',{paragraph:p,pos,len},()=>a.p.evaluate(({marker,pos,len})=>{
  const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')),m=ed.getModel(),start=m.getValue().indexOf(marker)+marker.length+pos
  const l=m.getPositionAt(start),r=m.getPositionAt(start+len)
  if(start<marker.length||l.lineNumber!==r.lineNumber)throw Error('invalid range')
  ed.setSelection(new window.monaco.Selection(l.lineNumber,l.column,r.lineNumber,r.column))
  ed.revealPositionInCenterIfOutsideViewport(l,1);ed.pushUndoStop();ed.focus()
 },{marker:marker.replace('p3 ','p'+p+' '),pos,len}))
 const key=(ms,key)=>at(ms,'key',{key},()=>a.p.keyboard.press(key))
 const series=async(ms,text,step)=>{for(const ch of text){await input(ms,ch);ms+=step}}
 const again=(ms,action)=>at(ms,action,{},()=>a.p.evaluate(action=>{
  const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex'))
  ed.trigger('keyboard',action,null)
 },action))
 if([1,9,10].includes(scene)){
  await ime(596,'やく')
  await ime(780,'訳注')
  await input(1020,'訳注','commit')
 }else if(scene===2){
  await wait(Math.max(0,t0+5150-Date.now()));assert(boot(),'boot not detected')
  await series(5200,'訳注',180)
 }else if(scene===3){
  await series(650,'\\textbf{追記}',125)
  await series(4950,'\\emph{New}',155)
 }else if(scene===4){
  await series(650,'$x^2$',180)
 }else if(scene===5){
  await series(650,'訳注',155)
  await key(4530,'Enter');await key(4730,'Enter')
  await key(6730,'Backspace');await key(6930,'Backspace')
  await input(8230,'文')
 }else if(scene===6){
  await series(650,'訳注',155)
  await select(4330,2,0);await series(4600,'追記',155)
  await select(6400,3,2);await input(6700,'文')
 }else if(scene===7){
  const paste='ここでは見出しに続く説明の順序を見直し、具体例を交えて、読み手に伝わる文章に整えることにします。'
  await input(650,paste,'paste')
  await select(4840,3,0,paste.length+53)
  await key(5480,'Backspace')
 }else if(scene===8){
  await select(555,3,0)
  await input(780,'訳注')
  await again(4640,'undo');await again(6660,'redo')
 }else throw Error('unplanned')
 const summary=await a.p.evaluate(marker=>{
  const ed=window.monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/main.tex')),m=ed.getModel()
  return [3,2].map(i=>{const k=marker.replace('p3 ','p'+i+' '),line=m.getValue().split('\n').find(s=>s.startsWith(k))
   return [line?.length,line?.slice(k.length,k.length+24)]})
 },marker)
 ev('edited',{summary})
}
