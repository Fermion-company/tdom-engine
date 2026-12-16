from pathlib import Path
D=Path(__file__).resolve().parent
X=D.parent/'probe101'
s=(X/'probe.mjs').read_text()
s=s.replace("doc=D+'/input'","doc=D+'/../prepared/projects/b'+process.argv[3]").replace("load('input-hashes')","load('../probe101/input-hashes')")
s=s.replace("const D=import.meta.dirname","const Z=import.meta.dirname,D=Z+'/b'+process.argv[3]").replace("for(const [p,hash]", "mkdirSync(D,{recursive:true});for(const [p,hash]")
s=s.replace("const instrument=read(D+'/observe.lua','utf8')","const instrument=\x60local cp_probe=dofile('\x24{Z}/state.lua')\x60")
s=s.replace('newckpt==1 or (newckpt>=965 and newckpt<=969)',"(newckpt==5 or newckpt==15 or (newckpt>5 and newckpt%64==5)) and (not io.open('\x24{D}/\x24{mode}'..(newckpt-1)..'.json','r'))")
s=s.replace('body, fk.getpid()', 'jenc')
s=s.replace("if newckpt==969 then JOB.outlines=true end","end\n        if flags:find('O',1,true) then JOB.outlines=true")
s=s.replace("if(mode==='restore'", "if(mode==='load'")
s=s[:s.index(" if(mode==='cap')")]+"""
 if(mode==='save'){
   const {Peer}=await import(E+'/peer.js')
   const sent=Peer.prototype.send,raw=Peer.prototype.sendRaw
   const wire={}
   Peer.prototype.send=function(line){
     const a=line.match(/^(JOB|STEP) (\\S+) (\\d+) /)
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
"""
s=s.replace("const src=read", """for(const f of (await import('node:fs')).readdirSync(D))if(f.startsWith(mode)&&/\\d+\\.(json|delta)$/.test(f))(await import('node:fs')).unlinkSync(D+'/'+f)
const src=read""")
(D/'probe.mjs').write_text(s)
