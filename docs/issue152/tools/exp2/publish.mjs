import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
import {publishState,digest,fileDigest} from '../../reopen-engine/engine/checkpoint/reopen-state.js'
const Z=import.meta.dirname,R=path.dirname(Z),E=path.resolve(R,'../reopen-engine/engine/checkpoint')
const keyFile=Z+'/seal.key'
if(!fs.existsSync(keyFile))fs.writeFileSync(keyFile,randomBytes(32),{mode:0o600,flag:'wx'})
const key=fs.readFileSync(keyFile)
for(const id of ['b196','b128']){
 const D=Z+'/'+id,doc=R+'/prepared/projects/'+id
 const read=n=>fs.readFileSync(D+'/'+n,'utf8'),load=n=>JSON.parse(read(n+'.json'))
 const gen=fs.readdirSync(doc+'/.tex64/cache/live-preview')[0]
 const store=doc+'/.tex64/cache/live-preview/'+gen
 const generation=fs.readdirSync(store).find(n=>n.startsWith('gen-'))
 const manifest=JSON.parse(fs.readFileSync(store+'/'+generation+'/manifest.json'))
 const file=manifest.rootRealPath+'/main.tex'
 const source=await fileDigest(doc+'/main.tex')
 const pdf=await fileDigest(doc+'/main.pdf'),trace=await fileDigest(doc+'/main.synctex.gz')
 assert(manifest.inputs.some(v=>v.sha256===source))
 for(const h of [pdf,trace])assert(manifest.artifacts.some(v=>v.sha256===h))
 const jobs=Object.values(load('wire'))
 const points=fs.readdirSync(D).filter(p=>/^save\d+\.delta$/.test(p)).map(p=>+p.match(/\d+/)[0]).filter(i=>i!==14).sort((a,b)=>a-b).map((start,n,a)=>({
   start,base:n===0?start:14,end:a[n+1]??jobs.length,seed:load('normalized')[n===0?start:14],delta:read('save'+start+'.delta')
 }))
 const deps=new Set([E+'/daemon.lua',E+'/reopen-state.lua',E+'/job-body.js',E+'/tex-templates.js',E+'/reopen-run.js'])
 const hashes=JSON.parse(fs.readFileSync(R+'/probe101/input-hashes.json'))
 for(const [f,h] of Object.entries(hashes))if(!f.includes('/scratchpad/')){assert.equal(await fileDigest(f),h);deps.add(f)}
 for(const [k,v] of Object.entries(load('save14').fonts)){
  if(k.startsWith('font:')&&v.startsWith('/'))deps.add(v.split(':')[0])
 }
 const inputs=[]
 for(const f of deps)inputs.push([f,await fileDigest(f)])
 for(const ext of ['aux','toc']){
  inputs.push([manifest.rootRealPath+'/main.'+ext,await fileDigest(doc+'/main.'+ext)])
 }
 const record={schema:1,file,source,pdf,trace,inputs,jobs,points}
 console.log(id,points.length,inputs.length,JSON.stringify(record).length)
 await publishState(doc,record,key)
}
