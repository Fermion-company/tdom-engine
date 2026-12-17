export async function measureFrame(target){
 return target.evaluate(()=>new Promise(resolve=>{
   let t, frames=0, first=0, done=false, gap=0, last
   const timer=setTimeout(()=>{done=true;resolve({ok:false,frames,timeout:true})},5500)
   function step(){
     if(done)return
     const now=performance.now()
     if(!t){t=now;last=now}else{
       frames++
       gap=Math.max(gap,now-last);last=now
       if(now-t<=1000)first++
       if(now-t>=2000){
         clearTimeout(timer);done=true
         const rate=frames*1000/(now-t)
         resolve({ok:rate>=50,frames,first,second:frames-first,ms:Math.round(now-t),maxGap:Math.round(gap),rate:+rate.toFixed(2),visibility:document.visibilityState});return
       }
     }
     requestAnimationFrame(step)
   }
   requestAnimationFrame(step)
 }))
}
export async function checkFrames(main,live){
 const [window,iframe]=await Promise.all([measureFrame(main),measureFrame(live)])
 console.log('frame-rate',JSON.stringify({window,iframe}))
 if(!window.ok||!iframe.ok)throw Error('FRAME_RATE_BELOW_50')
 return {window,iframe}
}
// The product creates its document iframe only after the first push.
// Preflight both surfaces before opening the project using the actual viewer
// assets in an embedded frame of this BrowserWindow. No server or project.
export async function preflight(a){
 const {p}=a
 const {readFileSync}=await import('node:fs')
 const {join}=await import('node:path')
 const web=join(process.env.TDOM_ENGINE_DIR,'web')
 const base='http://127.0.0.1:48673/'
 const serve=async route=>{
   let name=new URL(route.request().url()).pathname.slice(1)||'index.html'
   if(!/^[a-z0-9-]+\.(?:html|css|c?js)$/.test(name))return route.fulfill({status:503,body:''})
   try{return await route.fulfill({contentType:name.endsWith('html')?'text/html':name.endsWith('css')?'text/css':'text/javascript',body:readFileSync(join(web,name))})}catch{return route.abort()}
 }
 await p.route(base+'**',serve)
 try{
  await p.evaluate(()=>{
    const f=document.createElement('iframe');f.id='reopen-frame-rate'
    f.style.cssText='position:fixed;right:0;top:0;width:720px;height:900px;z-index:100001;pointer-events:none'
    f.src=new URL('./pdf-viewer.html?embed=1&preflight=1',location.href);document.body.append(f)
  })
  const pdf=await p.locator('#reopen-frame-rate').elementHandle().then(e=>e.contentFrame())
  const h=await pdf.waitForSelector('#pdf-live-frame',{state:'attached',timeout:5500})
  await pdf.evaluate(src=>{
     document.body.classList.add('is-live')
     const f=document.getElementById('pdf-live-frame')
     f.src=src;f.setAttribute('aria-hidden','false')
  },base+'?embed=1&activationId=preflight')
  const frame=await h.contentFrame()
  await frame.waitForSelector('#pages',{state:'attached',timeout:5000})
  await frame.waitForFunction(()=>typeof window.tdomTeardown==='function',null,{timeout:3000})
  if(!await h.evaluate(e=>e.checkVisibility({opacityProperty:true,visibilityProperty:true})&&e.offsetWidth>0&&e.offsetHeight>0))throw Error('viewer hidden')
  const [window,viewer,iframe]=await Promise.all([measureFrame(p),measureFrame(pdf),measureFrame(frame)])
  console.log('frame-rate',JSON.stringify({window,viewer,iframe}))
  if(!window.ok||!viewer.ok||!iframe.ok)throw Error('FRAME_RATE_BELOW_50')
  return {window,viewer,iframe}
 }finally{
   await p.evaluate(()=>document.getElementById('reopen-frame-rate')?.remove())
   await p.unroute(base+'**',serve)
 }
}
