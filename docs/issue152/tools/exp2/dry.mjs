import fs from 'node:fs'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {clean} from '../setup.mjs'
import {readState,digest} from '../../reopen-engine/engine/checkpoint/reopen-state.js'
import {reopenPaper} from '../../reopen-engine/engine/reopen-paper.js'
import {CheckpointEngine} from '../../reopen-engine/engine/checkpoint/engine-v3.js'
const n='b196',D=import.meta.dirname,root=process.cwd()+'/projects/'+n
clean(n)
const file=root+'/main.tex',src=fs.readFileSync(file,'utf8')
const aux=fs.readFileSync(root+'/main.aux','utf8')
const art=ext=>({filePath:root+'/main.'+ext,sha256:digest(fs.readFileSync(root+'/main.'+ext))})
const proof={source:src,rootHash:digest(src),pdf:art('pdf'),synctex:art('synctex.gz')}
const ctrl=new AbortController()
const work=D+'/dry-'+Date.now()
fs.mkdirSync(work)
const saved=await readState(root,file,proof,ctrl.signal)
assert(saved,'saved state')
const paper=await reopenPaper(work,file,proof,root,ctrl.signal)
assert(paper,'paper')
paper.saved=saved
const eng=new CheckpointEngine({docDir:root,workDir:work})
const t=performance.now(),a='Mk16x1p3 '
try{
 const opened=eng.open(src,file,{canonicalBaseline:false,projectSeeds:false,buildAux:aux})
 opened.catch(()=>{})
 eng.canonicalBodyWork++
 for(let i=0;i<500&&!eng.checkpoints.get(0);i++)await wait(10)
 console.log('cp0',performance.now()-t,eng.opening?.rev,eng.mode)
 let seq=0
 for(const ins of ['訳注','\\textbf{追記}','\\emph{New}','追記'.repeat(25),'もう一回']){
  const rev=eng.opening?.rev
  const q=performance.now()
  const changed=src.replace(a,a+ins)
  let reason='none'
  const ret=await paper.patchesFor(changed,paper.seq=++seq,r=>eng.typesetReopen({...r,rev,decline:x=>{reason=x;return null}},null))
  console.log('attempt',seq,performance.now()-q,reason,ret?.[0]?.page,ret?.[0]?.rows.map(r=>[r.lines.length,r.text.slice(0,22)]),[...eng.checkpoints.keys()],eng.diagnostics.slice(-1))
  if(!ret&&seq===1)break
 }
 await opened
 console.log('resident',eng.pages.length)
}finally{ctrl.abort();paper.close();await eng.close()}
