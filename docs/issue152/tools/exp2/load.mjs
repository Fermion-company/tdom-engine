import {readFileSync as read,writeFileSync as write,existsSync as exists,mkdirSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {gzipSync} from 'node:zlib'
export default async function({e,root,src,doc,save,load,sha,D,Z,E}){
 const {awaitWaiter}=await import(E+'/waiters.js')
 const {documentBounds,segmentBody}=await import(E+'/../segmenter.js')
 const {body,literalEnvs}=documentBounds(src)
 const blocks=segmentBody(src.slice(body.start,body.end),body.start,{literalEnvs})
 const wire=load('wire'),spec=load('../../precision/b'+process.argv[3]+'.cases')
 assert.equal(sha(src),spec.sha256)
 for(let i=0;i<1000&&(!root()||!e.geometry?.textwidth);++i)await delay(10)
 assert(root()&&e.geometry?.textwidth)
 assert.equal(e.checkpoints.size,0)
 assert.deepEqual(e.geometry,load('geometry'))
 const start=performance.now(),stamp=()=>performance.now()-start
 const times=[],samples=[],log=[]
 let marker=0
 async function issue(peer,i,kind='STEP',edit=null,paint=false){
    const n=wire[i],b=blocks[i]
    assert(n)
    assert.equal(sha(b.text),n.source)
    let raw=n.pre.replace('[BLOCK]',()=>b.text)
    assert.equal(sha(raw),n.job,'source mismatch '+i)
    if(edit){
      const line=src.split('\n')[edit.num-1]
      const updated=line.slice(0,edit.pos)+edit.ins+line.slice(edit.pos+edit.drop)
      assert(raw.includes(line))
      raw=raw.replace(line,()=>updated)
    }
    const job=Buffer.from(raw)
    const id='x'+(++marker)
    const galley=awaitWaiter(e.waiters,'galley:'+id,5000)
    const end=edit?-1:i+1
    const continued=edit?null:awaitWaiter(e.waiters,'ckpt:'+end,5000)
    const pending=Promise.all([galley,continued])
    peer.send(kind+' '+id+' '+end+' '+job.length+' - B 0'+(paint?' O':'')+'\n')
    peer.sendRaw(job)
    const [g,next]=await pending
    if(next){
       assert.notEqual(next.pid,root().pid)
       if(kind==='STEP')assert.equal(peer.pid,next.pid)
       e.checkpoints.delete(end)
    }
    g.block=n.id
    return {g,next}
 }
 const folder=D+'/galleys'
 mkdirSync(folder,{recursive:true})
 const out=(name,g)=>write(folder+'/'+name+'.gz',gzipSync(JSON.stringify(g),{level:1}))
 const groups=new Map()
 const quick=process.argv[4]==='quick'
 const sequence=[...spec.cases]
 for(const c of spec.cases.filter(c=>c.action==='insert')){
  for(const [action,ins] of [['bold','\\textbf{追記}'],['math','$x^2$']])
   sequence.push({...c,action,ins,key:c.key.replace(/insert$/,action)})
 }
 if(process.argv[3]==='196')sequence.push({tag:'Mk16x1p3',num:src.split('\n').findIndex(l=>l.startsWith('Mk16x1p3 '))+1,action:'demo',ins:'追記',pos:48,drop:0,key:'demo',ch:16})
 for(const c of sequence){
   const i=blocks.findIndex(b=>b.text.includes(c.tag+' '))
   assert(i>=0)
   if(!groups.has(i))groups.set(i,[])
   groups.get(i).push(c)
 }
 function validate(n){
   const s=load('save'+n),r=load('load'+n); if(n>14)s.signature=load('save14').signature
   const d=read(D+'/save'+n+'.delta','utf8'),a=read(D+'/load'+n+'.delta','utf8')
   const miss=d.split('\n').filter(v=>!a.split('\n').includes(v)),extra=a.split('\n').filter(v=>!d.split('\n').includes(v))
   if(s.signature!==r.signature || miss.length || extra.length)console.log('mismatch',n,s.signature,r.signature,miss.length,extra.length,miss.slice(0,2),extra.slice(0,2))
   log.push({n,old:s.signature,now:r.signature,goal:[s.goal,r.goal],apply:r.apply,total:r.total,miss:miss.length,extra:extra.length,record:s.log?.filter(k=>!r.log.includes(k)).length})
   save('validation',log)
   assert(!miss.length&&!extra.length&&s.signature===r.signature,'readback '+n)
 }
 async function visit(peer,i,kind='STEP'){
   const cs=groups.get(i)??[]
   for(const c of cs){
     const {g}=await issue(peer,i,'JOB',c,true)
     out(c.key,g);samples.push({...c,i,closure:g.closure,at:stamp()})
   }
   const {g,next}=await issue(peer,i,kind,null,!!cs.length)
   if(i===4||i===14||i>4&&i%64===4)validate(i)
   if(cs.length||i>=964&&i<=968)out('old-'+i,g)
   return next
 }
 let first=root()
 for(let i=0;i<14;i++){
   first=await visit(first,i,i?'STEP':'JOB')
 }
 const warm=(await issue(first,14,'JOB')).next
 warm.send('DIE\n');validate(14)
 times.push({stage:'warm',ms:stamp()})
 console.log('initialized',times[0])
 for(let ch=1;ch<=(blocks.length-4)/64;ch++){
    if(quick&&ch!==16)continue
    const ix=4+64*(ch-1),offset=ch===1?14:ix
    const last=Math.max(...[...groups.keys()].filter(i=>i>=ix&&i<ix+64))
    if(last<offset)continue
    let peer=first
    const t=stamp()
    for(let i=offset;i<=last;i++)peer=await visit(peer,i,i===offset?'JOB':'STEP')
    peer.send('DIE\n')
    times.push({ch,offset,last,ms:stamp()-t})
    console.log('ok',ch,samples.length,stamp().toFixed())
 }
 first.send('DIE\n')
 save('sampled',samples);save('timing',times)
}
