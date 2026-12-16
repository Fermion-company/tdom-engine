import {registerHooks} from 'node:module'
registerHooks({load(url,c,next){
 const u=next(url,c)
 if(!url.endsWith('reopen-paragraph.js'))return u
 const src=String(u.source).split('\n').map((l,i)=>i>=172&&i<229?l.replaceAll('return false;','throw Error("rejection on line '+(i+1)+'");'):l).join('\n')
 return {...u,source:src}
}})
const {verify}=await import('./compare.mjs')
import fs from 'node:fs'
const get=p=>JSON.parse(fs.readFileSync(p+'.json'))
console.log(verify(get('live-968'),get('p101').draw,get('geometry')))
