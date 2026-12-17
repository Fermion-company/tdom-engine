import {readFileSync as read,writeFileSync as write,existsSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {check,proof,engine,fingerprint} from './point.mjs'
import assert from 'node:assert/strict'
const sha=b=>createHash('sha256').update(b).digest('hex'),load=p=>JSON.parse(read(p+'.json'))
const h=load('input-hashes')
const p=proof()
const original={identity:fingerprint(),engine:engine(),delta:sha(read('delta.tsv')),root:sha(read('save0.tsv')),geometry:sha(read('geometry.json'))}
assert.equal(check(p,original),'candidate')
function flip(bytes){const mod=Buffer.from(bytes);mod[mod.length>>1]^=1;return sha(mod)}
function variant(path){
 const file=Object.keys(h).find(f=>f.endsWith(path))
 assert(file,'input absent')
 return sha(JSON.stringify({...h,[file]:flip(read(file))}))
}
const fontPaths=Object.values(load('live-968').fonts).map(f=>f.file)
const cache=Object.keys(h).find(f=>f.endsWith('/haranoajimincho-regular.luc'))
assert(cache)
const inventory=fontPaths.map(f=>({name:f.split('/').at(-1),inOriginal:Object.hasOwn(h,f),now:sha(read(f)),flip:flip(read(f))}))
const inventoryMiss=fontPaths.filter(f=>!Object.hasOwn(h,f)).length
const offline={...h};for(const file of fontPaths)offline[file]=sha(read(file))
const extra={...p,identity:sha(JSON.stringify(offline))}
const fontTests=fontPaths.map(f=>({inOriginal:Object.hasOwn(h,f),changedFingerprintIfOnlyOriginalInputs:check(p,original),withCoverageTest:inventoryMiss?'incomplete':'candidate',separateControl:check(extra,{...original,identity:sha(JSON.stringify({...offline,[f]:flip(read(f))}))})}))
const readState=n=>Object.fromEntries(read(n+'.tsv','utf8').split('\n').filter(s=>s.startsWith('lua:')).map(s=>s.split('\t')))
const a=readState('save964'),b=readState('readback')
const unknown=Object.keys(a).some(k=>a[k]!==b[k])
const cases=[
 ['absent',null,{},'absent'],
 ['one-byte',p,{delta:flip(read('delta.tsv'))},'damage'],
 ['source',p,{identity:variant('/main.tex')},'input'],
 ['font-cache',p,{identity:variant(cache)},'input'],
 ['aux',p,{identity:variant('/main.aux')},'input'],
 ['different-CP0',p,{root:flip(read('save0.tsv'))},'root'],
 ['unknown-Lua',p,{unsupported:unknown},'unsupported'],
 ['missing-layout',{...p,snapshot:undefined},{},'entry'],
 ['unknown-lookahead',{...p,snapshot:{...p.snapshot,pending:['unknown']}},{},'entry'],
 ['real-fresh-CP0',p,{root:sha(read('fresh0.tsv'))},'root']
]
const checks=[]
for(const [id,s,patch,expect] of cases){
 const got=check(s,{...original,...patch})
 checks.push({id,expect,got});assert.equal(got,expect)
}
const statuses=['input/main.tex','input/main.pdf','input/main.aux','input/main.synctex.gz','input/main.toc'].map(p=>({p,hash:sha(read(p))}))
assert.equal(fingerprint(),original.identity)
write('negative.json',JSON.stringify({checks,statuses,inventory,fontTests},null,1))
console.log(checks,fontTests)
