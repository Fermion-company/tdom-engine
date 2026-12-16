import {classList} from './css.mjs';

// One scrolling root per VM, with the application's own event listeners.
export function viewport(v,w,view,observe) {
  const root=v.pagesEl, handlers=new Map();
  Object.assign(root,{scrollTop:0,clientHeight:w.height,
    addEventListener(k,f){if(!handlers.has(k))handlers.set(k,new Set());handlers.get(k).add(f);},
    removeEventListener(k,f){handlers.get(k)?.delete(f);},
    getBoundingClientRect:()=>({top:0,bottom:root.clientHeight,left:0,width:600,height:root.clientHeight})});
  Object.defineProperty(root,'scrollHeight',{get:()=>820*(w.doc.count??2)-20});
  function dispatch(k,e){for(const fn of handlers.get(k)??[])fn(e);}
  function sync(){
    if(!w.doc.volume)return;
    const before=w.visible, next=new Set();
    for(let n=1;n<=w.doc.count;n++){
      const y=(n-1)*820-root.scrollTop;
      if(y<root.clientHeight&&y+800>0)next.add(n);
    }
    w.visible=next;
    for(const n of before)if(!next.has(n))observe(n,false);
    for(const n of next)if(!before.has(n))observe(n,true);
  }
  function scroll(n,kind='wheel'){
    const to=Math.max(0,Math.min((n-1)*820,root.scrollHeight-root.clientHeight));
    let prevented=false;
    if(kind==='wheel')dispatch('wheel',{deltaY:to-root.scrollTop,cancelable:true,
      preventDefault(){prevented=true;}});
    if(!prevented)root.scrollTop=to;
    dispatch('scroll',{});
    sync();
    w.log('scroll',{to,top:root.scrollTop,protected:!!handlers.get('wheel')?.size});
  }
  function resize(height){
    root.clientHeight=height;
    root.scrollTop=Math.max(0,Math.min(root.scrollTop,root.scrollHeight-height));
    dispatch('scroll',{});sync();
  }
  return {sync,scroll,resize};
}

// Use the real generation barrier. Each decoded image is an independent
// immutable payload, separate from its destination and the expected ticket.
export function canonical(v,w,element) {
  let serial=100;
  function install(n,page,src,payload){
    const img=element('img');
    Object.assign(img,{classList:classList('canon'),complete:true,naturalWidth:600,naturalHeight:800,
      dataset:{src},src,payload:Object.freeze({...payload})});
    page.querySelector('img.canon')?.remove();
    page.append(img);
    page.dataset.canonPresentedRev=String(payload.rev);
    page.dataset.canonPresentedSrc=src;
    page.dataset.canonPresentedId=src.split('=')[1];
    page.classList.remove('awaiting-canonical');
  }
  return (images,near=false)=>{
    const rev=w.server.engine.srcRev, id=++serial,pageCount=images.length;
    const documentEpoch=w.server.epoch();
    const batch={key:String(id),id,rev,pageCount,documentEpoch,sealed:true,snapshot:{},editorStage:{},expected:new Map()};
    v.canonical={id,rev,pageCount};
    const viewport=v.pagesEl.getBoundingClientRect();
    for(const [i,payload] of images.entries()){
      const n=i+1,page=v.ensureShell(n),rect=page.getBoundingClientRect();
      const src='/canonical/'+n+'.svg?c='+id;
      if(v.usesCanonicalSurface())v.prepareOpaqueShell(page);
      page.dataset.canonWanted=src;
      if(near&&(rect.bottom<viewport.top-2*viewport.height||rect.top>viewport.bottom+2*viewport.height))continue;
      batch.expected.set(n,{page,src,apply(){install(n,page,src,payload);}});
    }
    v.opaqueCanonicalBatches.set(batch.key,batch);
    v.tryCommitOpaqueCanonicalBatch(batch);
    const ok=v.committedCanonicalGeneration?.id===id;
    w.log('commit',{ok,rev,id,pages:[...batch.expected.keys()]});
    return {ok,rev,id,numbers:[...batch.expected.keys()]};
  };
}
