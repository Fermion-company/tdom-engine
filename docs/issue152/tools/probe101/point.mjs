import fs from 'node:fs'
import {createHash,createHmac,randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
let D=import.meta.dirname
const read=n=>fs.readFileSync(D+'/'+n),sha=b=>createHash('sha256').update(b).digest('hex')
const json=n=>JSON.parse(read(n+'.json'))
export const fingerprint=()=>{
 let rows=json('input-hashes')
 for (const p of Object.keys(rows))rows[p]=sha(fs.readFileSync(p))
 return sha(JSON.stringify(rows))
}
export function proof(){
 let data=read('point.json')
 const seal=createHmac('sha256',read('local-key')).update(data).digest('hex')
 assert.equal(seal,read('signature').toString())
 return JSON.parse(data)
}
export function check(p,input){
 if(!p)return 'absent'
 if(input.identity!==p.identity)return 'input'
 if(input.engine!==p.engine)return 'engine'
 if(input.delta!==p.delta)return 'damage'
 if(input.geometry!==p.geometry||!p.snapshot||p.snapshot.pageCount!==100||p.snapshot.pending.length||p.snapshot.deferlist.length||p.start!==964||p.end!==968)return 'entry'
 if(input.root!==p.root)return 'root'
 if(input.unsupported)return 'unsupported'
 return 'candidate'
}
export const engine=()=>sha(Buffer.concat(['daemon.lua','tex-templates.js','engine-v3.js','job-body.js','pagebuilder.js'].map(p=>read('../../reopen-engine/engine/checkpoint/'+p))))
if(process.argv[1]===D+'/point.mjs'){
 const bounds=json('bounds').slice(1,6)
 const run=json('run-info')
 const snap=run.snapshots.find(s=>s.pageCount===100)
 const first=run.offsets[1]
 assert.equal(snap.si-first,2)
 const doc=read('input/main.tex').toString()
 const idx=bounds[0].start
 const point={identity:fingerprint(),engine:engine(),geometry:sha(read('geometry.json')),delta:sha(read('delta.tsv')),root:sha(read('save0.tsv')),start:964,end:968,first,snapshot:snap,offset:Buffer.byteLength(doc.slice(0,idx)),line:doc.slice(0,idx).split('\n').length,blocks:bounds.map((b,i)=>({id:b.id,source:b.hash,job:json('wire-'+(964+i)).body})),tails:json('units')[1].slice(0,2).map(u=>u.t)}
 assert.equal(point.delta,json('cost').hash)
 assert(json('control').ok)
 const key=randomBytes(32),data=JSON.stringify(point)
 fs.writeFileSync(D+'/local-key',key,{mode:0o600})
 fs.writeFileSync(D+'/point.json',data)
 fs.writeFileSync(D+'/signature',createHmac('sha256',key).update(data).digest('hex'))
 console.log({bytes:data.length,position:point.offset,line:point.line,snap:point.snapshot.si,entry:point.tails})
}
