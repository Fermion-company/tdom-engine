import {readFileSync as read,writeFileSync as write,existsSync as exists, mkdirSync,copyFileSync as copy} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
const Z=import.meta.dirname,D=Z+'/b'+process.argv[3], E=process.env.TDOM_ENGINE_DIR+'/engine/checkpoint', doc=Z+'/../prepared/projects/b'+process.argv[3], mode=process.argv[2]
const sha=v=>createHash('sha256').update(v).digest('hex'),save=(p,o)=>write(D+'/'+p+'.json',JSON.stringify(o)),load=p=>JSON.parse(read(D+'/'+p+'.json'))
assert(process.env.TDOM_MAX_CHECKPOINTS==='8' && read(Z+'/../../engine.lock/owner','utf8').startsWith('holder: v0.1.36 reopen (codex)'))
mkdirSync(D,{recursive:true});for(const [p,hash] of Object.entries(load('../../probe101/input-hashes')))assert.equal(sha(read(p)),hash,p)
for(const f of (await import('node:fs')).readdirSync(D))if(f.startsWith(mode)&&/\d+\.(json|delta)$/.test(f))(await import('node:fs')).unlinkSync(D+'/'+f)
const src=read(doc+'/main.tex','utf8'),aux=read(doc+'/main.aux','utf8')
const work=D+'/'+mode+'-'+Date.now()
mkdirSync(work)
console.log('work',work)
const instrument=`local cp_probe=dofile('${Z}/state.lua')`
const lua=read(E+'/daemon.lua','utf8').replace('trailMarks = trail_marks,','trailMarks = trail_marks, debugTrail = blk_trail,').replace('function tdom_wait()',instrument+'\nfunction tdom_wait()').replace('if cmd == \'JOB\' and newckpt == -1 and flags == \'V\' then',`if ((newckpt==5 or newckpt==15 or (newckpt>5 and newckpt%64==5)) and (not io.open('${D}/${mode}'..(newckpt-1)..'.json','r'))) then
          local worked,err=pcall(cp_probe, ${JSON.stringify(mode)}, newckpt-1, ${JSON.stringify(D)}, jenc)
          if not worked then local f=io.open('${D}/${mode}.error','w'); f:write(tostring(err)); f:close(); fk._exit(3) end
          end
        if flags:find('O',1,true) then JOB.outlines=true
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
 if(mode==='load'&&msg.kind==='HELLO'&&msg.role==='ckpt'&&msg.idx===0){peer.pid=msg.pid;return}
 if(msg.kind==='CKPT'&&[1,965,969].includes(msg.idx))console.log('point',msg.idx,peer.pid)
 return before(peer,msg)
}
try{
 const op=e.open(src,doc+'/main.tex',{canonicalBaseline:false,projectSeeds:false,buildAux:aux})
 e.canonicalBodyWork=(e.canonicalBodyWork??0)+1
 op.catch(ex=>console.log('op error',ex.message.slice(0,230)))

 if(mode==='save'){
   const {Peer}=await import(E+'/peer.js')
   const sent=Peer.prototype.send,raw=Peer.prototype.sendRaw
   const wire={}
   Peer.prototype.send=function(line){
     const a=line.match(/^(JOB|STEP) (\S+) (\d+) /)
     if(a && +a[3]>0 && !wire[+a[3]-1])this.note={idx:+a[3]-1,id:a[2]}
     return sent.call(this,line)
   }
   Peer.prototype.sendRaw=function(buf){
     if(this.note){
       const n=this.note;this.note=null
       const b=e.blocks[n.idx]
       if(!buf.toString().includes(b.text))console.log("transformed",n.idx)
       wire[n.idx]={id:n.id,source:sha(b.text),job:sha(buf),pre:buf.toString().replace(b.text,'[BLOCK]')}
     }
     return raw.call(this,buf)
   }
   await op
   console.log('opened',e.blocks.length,e.mode,e.pages?.length,e.diagnostics.slice(-1))
   assert.equal(e.pages.length,+process.argv[3])
   save('wire',wire);save('geometry',e.geometry)
   const r=e._pageRun
   save('pageRun',{snapshots:r.run.snapshots,offsets:r.offsets,starts:e.pages.map(p=>p.draw.map(d=>[d.u.blockId,d.y]))})
   assert(exists(D+'/save68.json'))
 }else{
    await (await import('./load.mjs')).default({e,root:()=>root,src,doc,save,load,sha,D,Z,E})
 }
}finally{await e.close()}
