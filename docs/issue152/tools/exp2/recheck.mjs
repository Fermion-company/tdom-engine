import {readFileSync as read,writeFileSync as write,mkdirSync,copyFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
const Z=import.meta.dirname,n=process.argv[2],D=Z+'/b'+n,E=process.env.TDOM_ENGINE_DIR+'/engine/checkpoint',doc=Z+'/../prepared/projects/b'+n
assert(['196','128'].includes(n))
assert.equal(process.env.TDOM_MAX_CHECKPOINTS,'8')
assert(read(Z+'/../../engine.lock/owner','utf8').startsWith('holder: v0.1.36 reopen (codex)'))
const sha=v=>createHash('sha256').update(v).digest('hex')
const get=f=>JSON.parse(read(D+'/'+f+'.json'))
const src=read(doc+'/main.tex','utf8'),aux=read(doc+'/main.aux','utf8')
assert.equal(sha(src),get('../../precision/b'+n+'.cases').sha256)
const work=D+'/repeat-'+Date.now()
mkdirSync(work)
const checkpoint=get('validation').map(b=>b.n)
const slots=[...new Set(checkpoint)]
const legacy=read(Z+'/state-preclock.lua','utf8').split('local function signature(v)')[1].split('local function pack')[0]
const instrument=`local function historical(v)${legacy}`
+
`local saved_point_module=dofile('${E}/reopen-state.lua')
local base_state
local points={${slots.map(i=>'['+i+']=true').join(',')}}
local function check_point(i)
  if not points[i] then return end
  local existing=io.open('${work}/'..i..'.bin','rb')
  if existing then existing:close();return end
  local start=os.gettimeofday()
  local raw,signature
  if i==4 or i==14 then
    local values,stamp=saved_point_module.capture()
    if i==14 then base_state=values end
    local current=historical(values)
    assert(values['cs:hour']=='assign_int:285' and values['count:285']==values['cs:c_sys_hour_int']:match('(%d+)$'))
    local backup=values['count:285']
    values['count:285']='21'
    local old=historical(values)
    values['count:285']=backup
    local log=assert(io.open('${work}/'..i..'.clock','w'))
    log:write(old..' '..current..' '..backup)
    log:close()
    raw=stamp
  else
    raw=saved_point_module.capture(assert(base_state))
  end
  local file=assert(io.open('${work}/'..i..'.bin','wb'))
  file:write(raw)
  file:close()
  file=assert(io.open('${work}/'..i..'.ms','w'))
  file:write((os.gettimeofday()-start)*1000)
  file:close()
  points[i]=false
end`
const lua=read(E+'/daemon.lua','utf8').replace('function tdom_wait()' ,()=>instrument+'\nfunction tdom_wait()').replace('        inject_job(body, false)', '        check_point(newckpt-1)\n        inject_job(body, false)')
assert(lua.includes('check_point(newckpt-1)'))
write(work+'/daemon.lua',lua)
copyFileSync(E+'/furniture-state.lua',work+'/furniture-state.lua')
registerHooks({load(url,ctx,next){const u=next(url,ctx)
 if(!url.endsWith('/checkpoint/engine-v3.js'))return u
 const code=String(u.source).replaceAll("path.join(DIR, 'daemon.lua')",JSON.stringify(work+'/daemon.lua'))
 assert.notEqual(String(u.source),code)
 return {...u,source:code}
}})
const {CheckpointEngine}=await import(E+'/engine-v3.js')
const e=new CheckpointEngine({workDir:work,docDir:doc})
try{
 const op=e.open(src,doc+'/main.tex',{canonicalBaseline:false,projectSeeds:false,buildAux:aux})
 e.canonicalBodyWork=(e.canonicalBodyWork??0)+1
 await op
 assert.equal(e.pages.length,+n)
 let total=0
 const mismatch=[],normalized={}
 for(const i of slots){
   const expected=i===4||i===14?get('save'+i).signature:read(D+'/save'+i+'.delta','utf8')
   const measured=read(work+'/'+i+'.bin','utf8')
   if(i===4||i===14){
     const [old,current,hour]=read(work+'/'+i+'.clock','utf8').split(' ')
     console.log({i,old,current,hour,expected,measured})
     if(old!==expected)mismatch.push(i)
     normalized[i]=measured
   }else if(measured!==expected)mismatch.push(i)
   total+=+read(work+'/'+i+'.ms','utf8')
 }
 console.log(JSON.stringify({work,slots:slots.length,mismatch,total}))
 assert.equal(mismatch.length,0);assert.deepEqual(normalized,get('normalized'))
}finally{await e.close()}
