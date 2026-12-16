import fs from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {verify} from './compare.mjs'
import {buildPages} from '../../reopen-engine/engine/checkpoint/pagebuilder.js'
import {buildStream} from '../../reopen-engine/engine/checkpoint/stream.js'
const D=import.meta.dirname,load=f=>JSON.parse(fs.readFileSync(D+'/'+f+'.json'))
const control=load('../probe101/control'),geo=load('b196/geometry'),p=load('../probe101/point')
const frames=Array.from({length:5},(_,j)=>JSON.parse(gunzipSync(fs.readFileSync(D+'/b196/galleys/old-'+(964+j)+'.gz'))))
const seq=frames.flatMap(galley=>buildStream({id:galley.block,galley},new Map()))
const s={...p.snapshot,si:p.snapshot.si-p.first}
const pages=load('b196/pageRun').starts.slice(0,s.pageCount).map((d,j)=>({number:j+1,draw:d}))
const rebuilt=buildPages(seq,geo,{dirtyFromSi:s.si,prevRun:{geo,pages,snapshots:[s],blockEntry:new Map(),blockShort:new Map(),blockEntryPage:new Map()}})
const out=verify(frames.at(-1),rebuilt[100].draw,geo)
const diffs=frames.map((g,i)=>{const c=load('../probe101/live-'+(964+i));return Object.keys(c).filter(k=>JSON.stringify(c[k])!==JSON.stringify(g[k]))})
console.log('match',out.ok,control.hash===out.hash,out.lines,out.dx,out.dy,diffs)
fs.writeFileSync(D+'/b196/p101-check.json',JSON.stringify({out,diffs}))
