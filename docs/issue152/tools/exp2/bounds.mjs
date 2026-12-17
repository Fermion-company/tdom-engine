import {readFileSync as read,writeFileSync as write,existsSync as exists,mkdirSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {normalizeGalleyFonts} from '../../reopen-engine/engine/checkpoint/font-registry.js'
import {noteFontOutlines,noteGlyphIndices} from '../../reopen-engine/engine/checkpoint/font-outlines.js'
import {runOutlinePieces,lineFidelity} from '../../reopen-engine/engine/checkpoint/fidelity.js'
import {miniUnits} from '../../reopen-engine/engine/checkpoint/stream.js'
import {verifyParagraph,restoredInkFits,flowRisk,flowBottom,composePage} from '../../reopen-engine/engine/checkpoint/reopen-paragraph.js'
import {indexSheets,printedRows} from '../../reopen-engine/engine/reopen-preview.js'
const Z=import.meta.dirname,D=Z+'/b'+process.argv[2],doc=Z+'/../prepared/projects/b'+process.argv[2],geo=JSON.parse(read(D+'/geometry.json'))
const raw=gunzipSync(read(doc+'/main.synctex.gz')).toString(),src=read(doc+'/main.tex','utf8')
const tag=raw.match(/^Input:(\d+):.*main.tex$/m)[1],index=new Int32Array(src.split('\n').length+3)
index.frames=new Float64Array(index.length*6)
indexSheets(raw,+tag,index,0,index.y=new Float64Array(index.length))
const sha=s=>createHash('sha256').update(s).digest('hex')
const run=(file,args)=>execFileSync('nice',['-n','10',file,...args],{maxBuffer:10_000_000,encoding:'utf8'})
const folder=D+'/sheets'
mkdirSync(folder,{recursive:true})
function paper(page,ext){
 const path=folder+'/'+page+'.'+ext
 if(!exists(path))write(path,run(ext==='svg'?'pdftocairo':'pdftotext',['-f',''+page,'-l',''+page,...(ext==='svg'?['-svg','-noshrink','-nocenter']:['-tsv']),doc+'/main.pdf','-']))
 return read(path,'utf8')
}
function frame(c){
 const page=index[c.num],a=index.frames,m=(c.num+1)*6,bp=1/65781.76
 if(page<1||a[m]!==page||a[m+5]<2)return null
 const x=a[m+2]*bp,width=a[m+1]*bp,first=a[m+3]*bp,last=a[m+4]*bp,step=(last-first)/(a[m+5]-1)
 const top=72+geo.topmargin+geo.headheight+geo.headsep,bottom=top+geo.textheight
 const rows=printedRows(paper(page,'tsv')),printed=rows.filter(r=>r.some(w=>w.y<=last&&w.y+w.height>=first))
 if(printed.length!==a[m+5]||printed[0][0].text!==c.tag)return null
 const y=Math.min(...printed[0].map(w=>w.y))-.2,edge=Math.max(...printed.at(-1).map(w=>w.y+w.height))+.2
 const height=edge-y,bodyHeight=Math.max(...printed[0].map(w=>w.height))
 let bodyStart=y
 for(const row of rows)for(const w of row)if(w.y>=top&&w.height<=bodyHeight+.49)bodyStart=Math.min(bodyStart,w.y)
 return {x,width,first,last,step,y,height,bottom,bodyStart,printed,before:printed.flat().map(w=>w.text).join('').replace(/\s/g,''),page,sourceStart:0,sourceLength:1}
}
const fonts=new Map()
function registerFont(key,meta){
 if(!meta.gi||meta.md||meta.vf||meta.mth)return
 noteFontOutlines(key,meta);noteGlyphIndices(key,meta.gi);fonts.set(key,meta)
}
function lines(p,key){
 const g=JSON.parse(gunzipSync(read(D+'/galleys/'+key+'.gz')))
 if(g.closure!=='native'||g.had_error||g.tdomGroupDelta)return null
 normalizeGalleyFonts(g,{diagnostics:[],registerFont})
 const units=miniUnits(g.items,'p',null),rows=[]
 for(const u of units){
  const y=p.first+u.yRel-units[0].yRel,glyphs=[]
  if(lineFidelity(u.ln,fonts,g.backend).exact)return null
  for(const r of u.ln.runs){
   if(r.rule&&r.w===0&&!r.t)continue
   if(!r.t||r.rule||r.m||r.c&&r.c!=='#000000')return null
   const parts=runOutlinePieces(r,fonts)
   if(parts?.length!==[...r.t].length||parts.some(a=>!a.d||a.rule))return null
   parts.forEach((a,j)=>glyphs.push({text:[...r.t][j],d:a.d.trim(),x:p.x+r.x+a.x,y:y+(r.dy??0)+a.y,font:r.f,size:r.s}))
  }
  if(!glyphs.length)return null
  rows.push({y,glyphs})
 }
 return rows
}
function paint(c){
 const p=frame(c)
 if(!p)return 'frame'
 const svg=paper(p.page,'svg')
 const previous=lines(p,'old-'+c.i),after=lines(p,c.key),ink=[]
 if(!previous)return 'old-glyph'
 if(!verifyParagraph(p,previous,svg,ink))return 'old-pdf'
 c.verified=true
 if(!after)return 'exact-only'
 if(after.some((r,k)=>Math.abs(r.y-p.first-p.step*k)>.49||r.glyphs.some(q=>Math.abs(q.y-r.y)>.49||q.x<p.x-.49||q.x>p.x+p.width)))return 'extent'
 if(!restoredInkFits(p,previous,after)){
for(const r of after)for(const g of r.glyphs){
const xy=g.d.match(/-?[\d.]+/g)?.map(Number)??[],xs=xy.filter((_,i)=>!(i%2)),ys=xy.filter((_,i)=>i%2)
const over=[p.x-g.x-Math.min(...xs),g.x+Math.max(...xs)-p.x-p.width,p.y-g.y-Math.min(...ys),g.y+Math.max(...ys)-p.y-p.height-after.at(-1).y+previous.at(-1).y]
if(Math.max(...over)>.0001)console.log(c.key,g.text,over.map(x=>x.toFixed(5)).join(' '))
}
return 'clipped'
}
 const fail=flowRisk(p,previous,after,svg)
 if(fail)return fail
 const delta=after.at(-1).y-previous.at(-1).y
 const bottom=flowBottom(p,delta,svg,ink)
 if(bottom==null)return 'tailInk'
 p.after=after.flatMap(r=>r.glyphs.map(g=>g.text)).join('')
 const before=src.split("\n")[c.num-1];p.sourceStart=src.split("\n").slice(0,c.num-1).join("\n").length+1;p.now=before.slice(0,c.pos)+c.ins+before.slice(c.pos+c.drop)
 const row=composePage([{p:{...p,bottom},old:previous,after}])?.[0]
 if(!row)return 'compose'
 const {x,width,height,y}=p
 const t=Array.from(row.text)
 const glyphs=row.glyphs.map(([n,x,y],i)=>[t[i],sha(row.paths[n]),x,y])
 Object.assign(c,{page:p.page,oldLines:previous.length,newLines:after.length,first:p.first,step:p.step,mask:{x,y,width,height},height,bottom,shift:row.delta,delta:row.delta,glyphs})
 return 'paint'
}
const stats={},all=JSON.parse(read(D+'/sampled.json'))
for(const c of all){c.reason=paint(c);const a=stats[c.action]??={};a[c.reason]=(a[c.reason]??0)+1}
write(D+'/bounds.jsonl',all.map(c=>JSON.stringify(c)).join('\n')+'\n')
console.log(all.length,stats)
