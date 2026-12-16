import {readFileSync as read,writeFileSync as write,appendFileSync as append, mkdirSync as mkdir} from 'node:fs'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {totalmem,loadavg} from 'node:os'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import {CheckpointEngine} from '../../reopen-engine/engine/checkpoint/engine-v3.js'
import {reopenPaper} from '../../reopen-engine/engine/reopen-paper.js'
import {changedLines,previewBudget} from '../../reopen-engine/engine/reopen-preview.js'
import {paragraphEdits,locateParagraph} from '../../reopen-engine/engine/checkpoint/reopen-paragraph.js'
import {setTimeout as sleep} from 'node:timers/promises'
const h=v=>createHash('sha256').update(v).digest('hex')
const [series,name,limit]=process.argv.slice(2)
const out=resolve('precision',series,name)
mkdir(out,{recursive:true})
const o=JSON.parse(read('precision/'+name+'.cases.json'))
const src=read(o.base+'/main.tex','utf8'),file=o.doc+'/main.tex'
assert.equal(h(src),o.sha256)
const work=out+'/engine'
mkdir(work,{recursive:true})
const artifact=ext=>{
 const filePath=o.doc+'/main.'+ext
 return {filePath,sha256:h(read(filePath))}
}
const budget=previewBudget(totalmem())
const proof={source:src,rootHash:o.sha256,pdf:artifact('pdf'),synctex:artifact('synctex.gz')}
const ctrl=new AbortController()
const paper=await reopenPaper(work,file,proof,o.doc,ctrl.signal)
assert(paper?.sheets,'baseline not usable')
const window={}
const node=tag=>({tag,children:[],attrs:{},setAttribute(k,v){this.attrs[k]=v},append(e){this.children.push(e)}})
vm.runInNewContext(read('../reopen-engine/web/reopen.js','utf8'),{
 window,document:{createElementNS(_,tag){return node(tag)}},IntersectionObserver:class{observe(){}disconnect(){}}
})
const paint=(seq,patches,entry,rev)=>{
 const {page:n,rows:[row]}=patches[0]
 assert.equal(patches.length,1)
 assert.equal(patches[0].rows.length,1)
 const {pageCount,papers}=paper
 const sheet={stream:'precision',epoch:1,rev,seq,budget,pageCount,papers,patches}
 const view=new window.TdomReopenView(sheet,n=>({dataset:{page:String(n)},classList:{contains:()=>false,remove(){}},querySelector:()=>null,append(svg){this.svg=svg}}),()=>{})
 const page=view.shells[n-1]
 const e={n,image:{src:'data:image/svg+xml;base64,'+entry.image},bytes:entry.bytes+Math.ceil(papers[n-1].w*papers[n-1].h*4)}
 view.pages.set(page,e)
 if(!view.paint(page,e))return null
 const [bg,mask,...rest]=page.svg.children
 assert.equal(bg.tag,'image');assert.equal(mask.tag,'rect');assert.equal(mask.attrs.fill,'white')
 const clip=rest.find(x=>x.tag==='svg')
 if(clip){assert.equal(clip.children[0].attrs.href,bg.attrs.href);assert.equal(clip.attrs.overflow,'hidden')}
 const glyphs=rest.filter(x=>x.tag==='path').map(x=>[x.attrs['data-char'],h(x.attrs.d.trim()),...x.attrs.transform.slice(10,-1).split(' ').map(Number)])
 assert.equal(glyphs.map(g=>g[0]).join(''),row.text)
 return {glyphs,mask:mask.attrs,clip:clip?.attrs,shift:clip?+clip.children[0].attrs.y:0,delta:row.delta,height:row.height,bottom:row.bottom}
}
const engine=new CheckpointEngine({workDir:work,docDir:o.doc})
const results=out+'/patches.jsonl'
write(results,'')
const lines=src.split('\n')
try{
 const opening=engine.open(src,file,{canonicalBaseline:false,projectSeeds:false})
 // Retain the opening revision for all samples as one fixture. No replacement daemon or synthetic JOB.
 engine.canonicalBodyWork=(engine.canonicalBodyWork??0)+1
 const report=await opening
 const rev=engine.opening?.rev
 const policy=engine.previewPolicy
 const root=engine.checkpoints.get(0)
 const setup={rev,mode:engine.mode,policy,root:!!root,geo:engine.geometry,pages:paper.pageCount,sha:proof.pdf.sha256}
 console.log('setup',name,rev,engine.mode,policy,!!root,paper.pageCount)
 write(out+'/setup.json',JSON.stringify(setup,null,1))
 assert(rev,'opening expired')
 if(engine.mode==='structured'&&policy==='structured')assert(root,'checkpoint absent')
 let seq=0
 const counts={}
 for(const c of (limit?o.cases.slice(0,+limit):o.cases)){
   const line=lines[c.num-1],at=c.pos
   const after=line.slice(0,at)+c.ins+line.slice(at+c.drop)
   const tmp=lines.slice();tmp[c.num-1]=after
   const text=tmp.join('\n')
   const page=paper.sheets[c.num],frame=paper.sheets.frames[(c.num+1)*6]
   const b={...c,seq:++seq,page,frame}
   const changes=changedLines(src,text,budget/4)
   b.reason=!changes?'unsupported':page<0?'split':!page?'noAnchor':'background'
   paper.seq=seq
   let entry
   const patches=await paper.patchesFor(text,seq,async args=>{
     entry=args.entry
     if(engine.mode!=='structured'||policy!=='structured'){
       b.reason=engine.mode==='structured'?policy:engine.mode
       return null
     }
     const group=paragraphEdits(args.edits,args.sheets,page,budget)
     const p=group&&locateParagraph(group[0],args.sheets,page,entry.tsv,engine.geometry,args.size)
     if(p)Object.assign(b,{first:p.first,step:p.step,oldLines:p.printed.length,oldText:p.before,expected:p.after})
     assert.equal(engine.checkpoints.get(0),root)
     return engine.typesetReopen({...args,rev,decline:r=>{
       b.reason=r==='location'&&frame===-1?'split':r==='location'&&frame!==page?'lineFrame':r
       return null
     }},null)
   })
   if(patches?.length){
     const projected=paint(seq,patches,entry,rev)
     b.reason=projected?'paint':'viewer'
     if(projected){
        Object.assign(b,projected)
        b.newLines=new Set(b.glyphs.map(g=>Math.round(g[3]*100))).size
        assert.equal(b.expected,b.glyphs.map(g=>g[0]).join(''))
     }
   }
   counts[b.reason]=(counts[b.reason]||0)+1
   append(results,JSON.stringify(b)+'\n')
   if(seq%40===0)console.log(seq,counts,loadavg()[0])
 }
 console.log(name,counts)
 write(out+'/counts.json',JSON.stringify(counts))
}finally{
 ctrl.abort();paper.close()
 engine.canonicalBodyWork--
 await engine.close()
}
