import fs from 'node:fs'
import {execFileSync as run} from 'node:child_process'
import {createRequire} from 'node:module'
import path from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
export const M=path.resolve('.'),req=createRequire(process.env.HOST+'/package.json')
export {fs,run,wait}
export const stamp=()=>new Date().toLocaleString('sv-SE',{timeZone:'Asia/Tokyo'})
export function log(s){console.log(stamp(),s);fs.appendFileSync(M+'/PROGRESS-reopen.md','- '+stamp()+' JST '+s+'\n')}
export async function until(fn,t=120000,step=100,label='timeout'){let end=Date.now()+t;for(;;){let x=await fn();if(x)return x;if(Date.now()>end)throw Error(label);await wait(step)}}
export async function launch(v,id){
 if(!fs.readFileSync(M+'/../engine.lock/owner','utf8').startsWith('holder: v0.1.36 reopen (opus-display)'))throw Error('lock absent')
 let cwd=process.env.HOST,profile=M+'/profiles/'+id,project=M+'/projects/'+id
 fs.mkdirSync(profile,{recursive:true})
 const app=await req('playwright')._electron.launch({cwd,args:['--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding','--disable-background-timer-throttling','--disable-features=CalculateNativeWinOcclusion','--force-device-scale-factor=2',cwd],timeout:60000,
 env:{...process.env,TEX64_E2E_USERDATA:profile,TEX64_E2E_FORCE_HEADLESS:'1',TEX64_ALLOW_MULTI_INSTANCE:'1',TEX64_AI_MODE_ENABLED:'0',TDOM_MAX_CHECKPOINTS:'8',TDOM_ENGINE_DIR:process.env.TDOM_ENGINE_DIR}})
 let bound
 const record=b=>{const m=String(b).match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);if(m)bound=m[1]}
 app.process().stdout?.on('data',record)
 app.process().stderr?.on('data',record)
 const t=Date.now()
 app.process().stdout?.on('data',b=>{if(b.toString().includes('[tdom]'))console.log(Date.now(),'main',b.toString().trim().slice(0,250))})
 app.process().stderr?.on('data',b=>{if(b.toString().includes('[tdom]'))console.log(Date.now(),'err',b.toString().trim().slice(0,250))})
 const p=await app.firstWindow()
 p.on('pageerror',e=>console.log('pageerror',e.message.slice(0,160)))
 await app.evaluate(({BrowserWindow,app})=>{const w=BrowserWindow.getAllWindows()[0];w.webContents.setBackgroundThrottling(false);w.setContentSize(1600,1000);app.dock?.hide()})
 const c=await p.context().newCDPSession(p)
 await c.send('Emulation.setFocusEmulationEnabled',{enabled:true})
 await p.waitForLoadState('domcontentloaded')
 if(await p.evaluate(()=>{let k='tex64.editor.feature.preview.realtime';if(localStorage.getItem(k)!=='true'){localStorage.setItem(k,'true');return true}}))await p.reload()
 await p.waitForLoadState('domcontentloaded')
 await p.addStyleTag({content:'#announcement-modal{display:none!important}'})
 await wait(1050)
 const open=()=>p.evaluate(path=>window.tex64Bridge.postMessage({type:'openRecentProject',path}),project)
 const file=async(f='main.tex')=>{await p.waitForSelector('button.file-item[data-path="'+f+'"]',{state:'attached',timeout:30000});await p.evaluate(f=>document.querySelector('button.file-item[data-path="'+f+'"]').click(),f)}
 let url
 const bridge=async()=>{
  if(!url)url=await pdf()?.evaluate(()=>document.querySelector('#pdf-live-frame')?.src?.match(/^http:\/\/127[.]0[.]0[.]1:\d+/)?.[0]).catch(()=>null)
  return {url:url||bound}
 }
 const status=async()=>{const u=(await bridge())?.url;return u&&await fetch(u+'/status').then(r=>r.json()).catch(()=>null)}
 const pdf=()=>p.frames().find(x=>x.url().includes('pdf-viewer.html'))
 const live=()=>pdf()?.childFrames().at(-1)
 const close=async()=>{await app.close().catch(()=>{});await wait(1100)}
 const ed=async()=>p.evaluate(()=>window.monaco?.editor.getEditors().map(e=>[e.getModel()?.uri.path,e.getPosition(),e.hasTextFocus()]))
 const info=async()=>{let s=await status();return {win:await p.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio,document.visibilityState,document.hasFocus()]),ed:await ed(),frames:p.frames().map(x=>x.url().split('?')[0].split('/').slice(-1)[0]),pdf:await pdf()?.evaluate(()=>document.body.className),eng:s&&[s.busy,s.srcRev,s.residentPages,s.mode,s.canonical?.rev,s.canonical?.runningRev,s.canonical?.error]}}
 return {app,p,c,open,file,bridge,status,pdf,live,info,ed,project,profile,close}
}
