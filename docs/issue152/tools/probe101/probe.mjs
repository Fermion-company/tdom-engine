import {readFileSync as read,writeFileSync as write,existsSync as exists, mkdirSync,copyFileSync as copy} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
const D=import.meta.dirname, E=process.env.TDOM_ENGINE_DIR+'/engine/checkpoint', doc=D+'/input', mode=process.argv[2]
const sha=v=>createHash('sha256').update(v).digest('hex'),save=(p,o)=>write(D+'/'+p+'.json',JSON.stringify(o)),load=p=>JSON.parse(read(D+'/'+p+'.json'))
assert(process.env.TDOM_MAX_CHECKPOINTS==='8' && read(D+'/../../engine.lock/owner','utf8').startsWith('holder: v0.1.36 reopen (codex)'))
for(const [p,hash] of Object.entries(load('input-hashes')))assert.equal(sha(read(p)),hash,p)
const src=read(doc+'/main.tex','utf8'),aux=read(doc+'/main.aux','utf8')
const work=D+'/'+mode+'-'+Date.now()
mkdirSync(work)
console.log('work',work)
const instrument=read(D+'/observe.lua','utf8')
const lua=read(E+'/daemon.lua','utf8').replace('function tdom_wait()',instrument+'\nfunction tdom_wait()').replace('if cmd == \'JOB\' and newckpt == -1 and flags == \'V\' then',`if (newckpt==1 or (newckpt>=965 and newckpt<=969)) then
          local worked,err=pcall(cp_probe, ${JSON.stringify(mode)}, newckpt-1, ${JSON.stringify(D)}, body, fk.getpid())
          if not worked then local f=io.open('${D}/${mode}.error','w'); f:write(tostring(err)); f:close(); fk._exit(3) end
          if newckpt==969 then JOB.outlines=true end
        end
        if cmd == 'JOB' and newckpt == -1 and flags == 'V' then`)
assert(lua.includes('local worked,err'))
write(work+'/daemon.lua',lua)
copy(E+'/furniture-state.lua',work+'/furniture-state.lua')
registerHooks({load(url,ctx,next){const u=next(url,ctx)
 if(!url.endsWith('/checkpoint/engine-v3.js'))return u
 const code=String(u.source).replaceAll("path.join(DIR, 'daemon.lua')",JSON.stringify(work+'/daemon.lua'))
 assert.notEqual(String(u.source),code)
 return {...u,source:code}
}})
const {CheckpointEngine}=await import(E+'/engine-v3.js')
const e=new CheckpointEngine({workDir:work,docDir:doc})
const before=e._onMessage.bind(e), acks=[]
let root,done=false
e._onMessage=(peer,msg)=>{
 if(msg.kind==='HELLO' && msg.role==='ckpt'&&msg.idx===0)root=peer
 if(mode==='restore'&&msg.kind==='HELLO'&&msg.role==='ckpt'&&msg.idx===0){peer.pid=msg.pid;return}
 if(msg.kind==='CKPT'&&[1,965,969].includes(msg.idx))console.log('point',msg.idx,peer.pid)
 return before(peer,msg)
}
try{
 const op=e.open(src,doc+'/main.tex',{canonicalBaseline:false,projectSeeds:false,buildAux:aux})
 e.canonicalBodyWork=(e.canonicalBodyWork??0)+1
 op.catch(ex=>console.log('op error',ex.message.slice(0,230)))
 if(mode==='cap'){
   for(let i=0;i<260&&!exists(D+'/caps.json')&&!exists(D+'/cap.error');++i)await delay(25)
   if(exists(D+'/cap.error'))throw Error(read(D+'/cap.error','utf8'))
   if(!exists(D+'/caps.json'))throw Error(e.rootLogRef?.().slice(-640)||'no caps')
   console.log('ok')
 }else if(mode==='save'){
   const {Peer}=await import(E+'/peer.js')
   const sent=Peer.prototype.send,raw=Peer.prototype.sendRaw
   const wire=new Map()
   Peer.prototype.send=function(line){
     const a=line.match(/^(JOB|STEP) (\S+) (\d+) /)
     if(a && +a[3]>=965 && +a[3]<=969){
       const ix=+a[3]-1
       this.note={idx:ix,id:a[2],kind:a[1],inPid:this.pid}
       wire.set(a[2],this.note)
     }
     return sent.call(this,line)
   }
   Peer.prototype.sendRaw=function(buf){
     if(this.note){
       const n=this.note;this.note=null
       n.body=sha(buf);n.bytes=buf.length
       n.pre=buf.toString().replace(e.blocks[n.idx].text,'[BLOCK]')
       save('wire-'+n.idx,n)
     }
     return raw.call(this,buf)
   }
   const dispatch=e._onMessage.bind(e)
   e._onMessage=(peer,msg)=>{
     if(msg.kind==='GALLEY'&&wire.has(msg.id)){
       const n=wire.get(msg.id)
       if(!exists(D+'/live-'+n.idx+'.json'))save('live-'+n.idx,msg.json)
       console.log('job',n.idx,msg.id,peer.pid,msg.json.closure)
     }
     return dispatch(peer,msg)
   }
   const r=await op
   console.log('opened',e.blocks.length,e.mode,e.pages?.length,e.diagnostics.slice(-1))
   const idx=e.blocks.findIndex(b=>b.text?.includes('Mk16x1p3'))
   console.log('target',idx,'keys',Object.keys(e.blocks[idx]).slice(0,20),'run',Object.keys(e._pageRun??{}),'pages',Object.keys(e.pages?.[100]??{}))
   assert.equal(idx,968)
   save('geometry',e.geometry)
   save('bounds',e.blocks.slice(963,972).map(b=>({id:b.id,start:b.start,end:b.end,hash:sha(b.text),stateVec:b.stateVec,refSnapshot:b.refSnapshot})))
   save('p101',e.pages?.[100]??{})
   if(e._pageRun){
     const r=e._pageRun
     save('run-info',{n:r.pages?.length,snapshots:r.run?.snapshots?.slice(98,102),offsets:r.offsets?.slice(963,973),keys:Object.keys(r.run??{})})
     save('units',r.seq?.slice(963,973)??[])
   }
   assert(exists(D+'/save964.json'))
 }else if(mode==='restore'){
   const {awaitWaiter}=await import(E+'/waiters.js')
   const {buildJobBlockBody}=await import(E+'/job-body.js')
   const {LabelTable}=await import(E+'/label-table.js')
   const {buildPages}=await import(E+'/pagebuilder.js')
   const {buildStream}=await import(E+'/stream.js')
   const {verify}=await import('./compare.mjs')
   const {proof,check,fingerprint,engine}=await import('./point.mjs')
   const {documentBounds,segmentBody}=await import(E+'/../segmenter.js')
   const {body,literalEnvs}=documentBounds(src)
   const blocks=segmentBody(src.slice(body.start,body.end),body.start,{literalEnvs})
   const p=proof()
   const table=new LabelTable(),links=new Map()
   table.beginHints(aux,false,blocks)
   const jobs=[]
   for(let i=p.start;i<=p.end;i++){
     const b=blocks[i],m=p.blocks[i-p.start];b.id=m.id
     assert.equal(sha(b.text),m.source)
     const j=buildJobBlockBody({block:b,idx:i,blocks,ck:{},labelTable:table,hrefTable:links,geometry:{}})
     assert.equal(sha(j.body),m.job)
     jobs.push(j)
   }
   const state={identity:fingerprint(),engine:engine(),delta:sha(read(D+'/delta.tsv')),root:sha(read(D+'/save0.tsv')),geometry:sha(read(D+'/geometry.json'))}
   assert.equal(check(p,state),'candidate')
   for(let i=0;i<1000&&(!root||!e.geometry?.textwidth);++i)await delay(10)
   assert(root&&e.geometry?.textwidth,'no new root')
   assert.equal(e.checkpoints.size,0)
   assert.deepEqual(e.geometry,load('geometry'))
   const start=performance.now(),stamp=()=>performance.now()-start
   const times=[],stream=[],children=[]
   console.log('new root',root.pid,'only saved job range',p.start,p.end)
   let peer=root
   const trace=[]
   for(const [k,j] of jobs.entries()){
      const i=p.start+k, id=j.jobId
      const galley=awaitWaiter(e.waiters,'galley:'+id,12000)
      const continuation=awaitWaiter(e.waiters,'ckpt:'+(i+1),12000)
      const all=Promise.all([galley,continuation])
      peer.send((k===0?'JOB':'STEP')+' '+id+' '+(i+1)+' '+j.body.length+' - B 0\n')
      peer.sendRaw(j.body)
      const [g,next]=await all
      assert.notEqual(next.pid,root.pid)
      if(k>0)assert.equal(next.pid,peer.pid)
      times.push(stamp());children.push(next.pid)
      console.log('replay',i,id,next.pid,g.closure,times.at(-1))
      e.checkpoints.delete(i+1)
      trace.push(g)
      stream.push(...buildStream({id,galley:g},new Map()))
      peer=next
   }
   assert.equal(e.checkpoints.size,0)
   assert.equal(new Set(children).size,1)
   peer.send('DIE\n')
   const geo=e.geometry
   const s={...p.snapshot,si:p.snapshot.si-p.first}
   assert.deepEqual(stream.slice(0,s.si).map(x=>x.t),p.tails)
   const {gunzipSync}=await import('node:zlib')
   const pageIds=[...gunzipSync(read(D+'/input/main.synctex.gz')).toString().matchAll(/^\{(\d+)$/gm)].map(m=>Number(m[1]))
   assert.equal(pageIds.length,196)
   const pages=pageIds.slice(0,s.pageCount).map(number=>({number}))
   const rebuilt=buildPages(stream,geo,{dirtyFromSi:s.si,prevRun:{geo,pages,snapshots:[s],blockEntry:new Map(),blockShort:new Map(),blockEntryPage:new Map()}})
   const page=rebuilt[100],assembled=stamp()
   assert.equal(page.folio,s.folio)
   const out=verify(trace.at(-1),page.draw,geo)
   const checked=stamp()
   console.log('compare',out.ok,out.dx,out.dy,out.different,out.lines,'ms',checked)
   const summary={times,assembled,checked,root:root.pid,children,out,position:page.draw.map(d=>[d.u.blockId,d.y]),folio:page.folio}
   save('result',summary)
   trace.forEach((g,i)=>save('new-'+(p.start+i),g))
 }else{throw Error(mode)}
}finally{await e.close()}
