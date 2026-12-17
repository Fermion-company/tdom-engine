import {readFileSync as read,writeFileSync as write} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {normalizeGalleyFonts} from '../../reopen-engine/engine/checkpoint/font-registry.js'
import {noteFontOutlines,noteGlyphIndices} from '../../reopen-engine/engine/checkpoint/font-outlines.js'
import {runOutlinePieces} from '../../reopen-engine/engine/checkpoint/fidelity.js'
import {verifyParagraph} from '../../reopen-engine/engine/checkpoint/reopen-paragraph.js'
const D=import.meta.dirname,load=p=>JSON.parse(read(D+'/'+p+'.json')),sha=b=>createHash('sha256').update(b).digest('hex')
export function verify(raw,draw,geo){
 const L=72+geo.oddsidemargin,T=72+geo.topmargin+geo.headheight+geo.headsep
 const g=structuredClone(raw),fonts=new Map()
 normalizeGalleyFonts(g,{diagnostics:[],registerFont:(k,f)=>{noteFontOutlines(k,f);noteGlyphIndices(k,f.gi);fonts.set(k,f)}})
 const ys=draw.filter(m=>m.u.blockId==='b969').map(m=>T+m.y)
 const built=g.items.filter(n=>n.k==='box').map(({runs},i)=>{
   const y=ys[i],glyphs=[]
   for(const r of runs){
     if(r.rule&&r.w===0&&!r.t)continue
     assert(r.t&&!r.rule&&!r.m&&(!r.c||r.c==='#000000'))
     const parts=runOutlinePieces(r,fonts),chars=[...r.t]
     assert.equal(parts?.length,chars.length)
     parts.forEach((a,j)=>glyphs.push({x:L+r.x+a.x,y:y+(r.dy??0)+a.y,text:chars[j],d:a.d.trim()}))
   }
   return {y,glyphs}
 })
 const words=read(D+'/p101.tsv','utf8').split('\n').map(l=>l.split('\t')).filter(a=>a[0]==='5')
 const first=words.find(a=>a[11]==='Mk16x1p3')
 assert(first)
 const printed=[]
 for(const w of words.filter(w=>w[2]===first[2]))(printed[+w[3]]??=[]).push({x:+w[6],text:w[11]})
 const svg=read(D+'/p101.svg','utf8')
 const [defs,body]=svg.split('</defs>')
 const pts=new Map([...defs.matchAll(/<(?:g|symbol) id="([^"]+)">\s*<path [^>]*?d="([^"]+)"/g)].map(m=>[m[1],m[2].trim()]))
 const uses=[...body.matchAll(/<use [^>]*?href="#([^"]+)" x="([^"]+)" y="([^"]+)"/g)].filter(m=>pts.has(m[1])).map(m=>({x:+m[2],y:+m[3],d:pts.get(m[1])}))
 const baselines=[...new Set(uses.filter(a=>a.y>+first[7]&&a.y<+first[7]+geo.baselineskip*3).map(a=>a.y))].sort((a,b)=>a-b)
 const p={printed,x:L,bottom:T+geo.textheight,y:baselines[0]-12,width:geo.textwidth,height:geo.baselineskip*2+16,
    first:baselines[0],step:geo.baselineskip,before:printed.flat().map(w=>w.text).join('')}
 const ok=verifyParagraph(p,built,svg,[])
 const exact=uses.filter(m=>baselines.includes(m.y)),all=built.flatMap(q=>q.glyphs)
 const dx=all.map((g,i)=>Math.abs(g.x-exact[i]?.x)),dy=all.map((g,i)=>Math.abs(g.y-exact[i]?.y))
 return {ok,ys,baselines,lines:built.map(a=>a.glyphs.length),glyphs:all.length,pdf:exact.length,perRow:printed.map((r,i)=>r.map(w=>w.text).join('')===built[i]?.glyphs.map(q=>q.text).join('')),dx:Math.max(...dx),dy:Math.max(...dy),different:all.filter((q,j)=>q.d!==exact[j]?.d).length,hash:sha(JSON.stringify(all)),state:g.state,group:raw.tdomGroupDelta,closure:raw.closure}
}
if(process.argv[1]===D+'/compare.mjs'){
 const a=verify(load('live-968'),load('p101').draw,load('geometry'))
 console.log(a)
 write(D+'/control.json',JSON.stringify(a,null,1))
 assert(a.ok)
}
