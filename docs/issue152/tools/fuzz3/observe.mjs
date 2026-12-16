import {id,resident} from './volume.mjs';

// The decoder consumes the mock server's ordered lists. The verifier
// separately projects the editor's source onto the requested placement.
export function decoded(w){
  return resident(w.doc,w.source,w.layout).map(dl=>{
    const lines=dl.commands.filter(c=>c.op==='glyphs').map(c=>({block:c.src,line:c.line,text:c.text,y:c.y}));
    return {page:dl.page,rev:w.server.engine.srcRev,text:lines.map(l=>l.text).join(''),lines};
  });
}
const short=s=>s?.length>64?s.slice(0,22)+'…'+s.slice(-12)+' ('+s.length+')':s;

function outlines(row) {
  let total=row.text.length*2+512;
  for(const d of row.paths)total+=d.length*2;
  for(const [i] of row.glyphs)total+=row.paths[i].length*2+256;
  return total;
}
const encoded=src=>(src?.split(',')[1]?.length??0)*2;
export function ledger(frame) {
  // Do not call used(): it may evict pages. Count a retained surface once,
  // including covers which were transferred out of the view on handoff.
  const view=frame.view(),covered=new Set();
  let active=0,parked=0,reserved=0,ink=0,parkedInk=0;
  for(const [map,away] of [[view?.pages,false],[view?.parked,true]]){
    if(!map)continue;
    for(const [p,entry] of map){
      const img=entry.image;
      const b=img?4*img.naturalWidth*img.naturalHeight+encoded(img.src):0;
      if(away)parked+=b;else active+=b;
      const svg=p.openingPaper;
      if(!svg)continue;
      covered.add(svg);
      for(const row of svg.openingRows??[]){
        const bill=outlines(row);
        ink+=bill;
        if(away)parkedInk+=bill;
      }
    }
  }
  for(const [p,job] of view?.loading??[]){
    if(!job.img?.src)continue;
    const box=view.sheet.papers?.[Number(p.dataset.page)-1]??view.sheet;
    const width=job.img.naturalWidth||Math.ceil(box.w*4/3);
    const height=job.img.naturalHeight||Math.ceil(box.h*4/3);
    reserved+=encoded(job.img.src)+width*height*4;
  }
  for(const p of frame.ctx.pageDivs.values()){
    const svg=p.openingCover;
    if(!svg?.isConnected||covered.has(svg))continue;
    const href=svg.firstElementChild?.attrs.href;
    if(href)active+=encoded(href)+4*(svg.pixels??600*800);
    for(const row of svg.openingRows??[])ink+=outlines(row);
  }
  return {active,parked,ink,parkedInk,reserved,total:active+parked+ink+reserved};
}

export function monitor(w) {
  const history=new Map(),tickets=new Map(),undone=new Map();
  let blocked,committed,typing;
  function check(n,actual,expected){
    if(!actual||actual.rev!==expected.rev||actual.page!==expected.page||actual.text!==expected.text){
      w.issue('canonical-mismatch',{page:n,expected,actual:actual?{page:actual.page,rev:actual.rev,text:actual.text}:null});
    }
  }
  function canon(near){
    if(!w.source||!w.frame||w.frame.view()||w.failed)return;
    const rev=w.server.engine.srcRev;
    const source=w.doc.history[w.mapRev.get(rev)]??w.doc.current();
    const expected=w.doc.layout(source,w.layout);
    const result=w.frame.commit(decoded(w),near);
    if(!result.ok){
      w.issue('canonical-stalled',{rev,near});
      return;
    }
    for(const n of result.numbers)tickets.set(n,{page:n,rev,text:expected[n-1]});
    committed=result;
    w.coverage.add(near?'canonical-near':'canonical-all');
  }
  function undo(before){
    const old=w.doc.words(before);
    for(const [block,text] of w.doc.words(w.doc.current())){
      const n=Number(block.match(/^p(\d+)/)[1]);
      if(old.get(block)!==text&&!w.visible.has(n)){
        undone.set(block,{n,removed:old.get(block),restored:text,index:w.doc.history.length-1});
      }
    }
  }
  function expectTyping(n) {
    if(!committed||!w.visible.has(n)||w.policy!=='structured')return;
    const c=w.frame.ctx;
    typing={n,demands:c.demands.length,rev:c.appliedSrcRev};
  }
  function checkTyping(c,shown){
    if(!typing||shown.revision<=typing.rev)return;
    const {n,demands}=typing;
    typing=null;
    const page=c.pageDivs.get(n),stage=c.provisionalStages.get(n);
    const ready=stage?.ready===true&&stage.sourceRev===shown.revision;
    const demand=c.demands.slice(demands).some(d=>d?.residentImpossible);
    const held=[...c.pageDivs].filter(([i,p])=>!w.visible.has(i)&&p.openingCover?.openingRows?.length).map(([i])=>i);
    if(held.length)w.coverage.add('typing-with-cover');
    const want=w.doc.layout(w.source,w.layout)[n-1];
    const delivered=shown.pages[n-1]?.text===want&&Number(page?.dataset.provRev)===shown.revision;
    if(held.length&&((ready&&!delivered)||demand))w.issue('typing-blocked',{page:n,rev:shown.revision,
      canonical:committed.rev,compatible:c.committedCanonicalGeneration?.residentLayoutCompatible,
      held,ready,delivered,demand,want:short(want),actual:short(shown.pages[n-1]?.text)});
  }
  function scroll(view,shown){
    const dest=view?.destination;
    if(!dest||view.loading.size||[...view.pages.values()].some(e=>e.timer)||dest.top===shown.top||view.sheet.pending){
      blocked=null;return;
    }
    const pages=[...dest.pages].map(p=>({n:Number(p.dataset.page),decoded:!!view.pages.get(p)?.image,drawn:!!p.openingPaper}));
    const key=shown.top+'/'+dest.top;
    const now=w.time.bindings.performance.now();
    if(blocked?.key!==key){blocked={key,now};return;}
    if(now-blocked.now>=500)w.issue('scroll-stalled',{top:shown.top,wanted:dest.top,ms:now-blocked.now,pages});
  }
  function inspect(shown){
    const c=w.frame.ctx, view=w.frame.view();
    scroll(view,shown);
    checkTyping(c,shown);
    const seq=view?.sheet.seq;
    if(view?.sheet.patches&&!view.sheet.pending){
      for(const change of undone.values())if(w.mapSeq.get(seq)>=change.index)change.confirmed=true;
      if(view.sheet.patches.some(p=>p.rows.length>1))w.coverage.add('multi-row');
    }
    if(w.carry!=null)w.coverage.add(w.carry?'carry-match':'carry-miss');
    const seen=new Map();
    for(const [i,p] of shown.pages.entries()){
      const n=i+1,inView=w.visible.has(n);
      if(tickets.has(n)){
        const expected=tickets.get(n);
        if(p.payload||shown.revision===expected.rev)check(n,p.payload,expected);
      }
      if(!shown.activated)continue;
      if(inView&&!p.visible){
        if(p.cssHidden)w.issue('css-blank',{page:n,opaque:shown.opaque,top:shown.top});
        if(w.scrolled&&!view&&!p.cssHidden)w.issue('scroll-blank',{page:n,top:shown.top,awaiting:p.awaiting,
          policy:w.policy,waiting:w.layout.pending.has(n),canonical:!!committed});
      }
      if(!p.visible)continue;
      const lines=p.payload?.lines&&p.payload.lines.map(l=>l.text).join('')===p.text?p.payload.lines:p.lines.slice();
      if(p.images.length){
        // Build lines underneath a mask have known identities. Recover
        // replacement characters from painted paths, never from <desc>.
        const svg=c.pageDivs.get(n).openingPaper??c.pageDivs.get(n).openingCover;
        const rows=svg?.openingRows??[];
        const chars=[...p.paths];
        const source=w.doc.history[w.mapSeq.get(+(p.seq??p.heldSeq))];
        const blocks=source?w.doc.blocks(source):[];
        const paths=svg?.children.filter(c=>c.localName==='path')??[];
        let offset=0;
        for(const row of rows){
          const block=blocks.find(b=>b.start===row.source.start&&b.end===row.source.end)?.id;
          if(!block){offset+=[...row.text].length;continue;}
          const slot=Number(block.split('b')[1]);
          for(const [j,line] of (row.lines??[]).entries()){
            const len=[...line.text].length;
            const y=Number(paths[offset]?.attrs.transform?.match(/ ([-.0-9]+)\)$/)?.[1]);
            lines.push({block,line:j+1,text:chars.slice(offset,offset+len).join(''),y});
            offset+=len;
          }
          const next=id(n,slot+1);
          lines.push({block:next,line:1,text:'next'+next,y:row.y+10+row.height+row.delta});
        }
      }
      const blocks=new Map();
      const version=p.images.length?w.mapSeq.get(+(p.seq??p.heldSeq)):
        w.mapRev.get(p.payload?.rev??Number(c.pageDivs.get(n)?.dataset.provRev));
      for(const l of lines){
        blocks.set(l.block,(blocks.get(l.block)??'')+l.text);
        if(!inView||!Number.isFinite(l.y)||!l.text)continue;
        // Same printed line, same editor state. Returning after a real
        // Undo is legal. Never equate a neighbour at the same y with it.
        if(version==null)continue;
        const k=JSON.stringify([version,n,l.block,l.text,l.line]);
        const ys=history.get(k)??[];
        if(!ys.length||Math.abs(ys.at(-1)-l.y)>0.5){
          if(ys.some(y=>Math.abs(y-l.y)<=0.5))w.issue('line-bounce',{
            page:n,block:l.block,line:l.line,text:short(l.text),multi:w.coverage.has('multi-row'),baselines:[...ys,l.y]});
          ys.push(l.y);
          history.set(k,ys);
        }
      }
      for(const [block,text] of blocks){
        const u=undone.get(block);
        if(u?.confirmed&&inView&&u.removed===text&&w.doc.words(w.doc.current()).get(block)===u.restored)
          w.issue('undo-resurrected',{page:n,block,seen:short(text),expected:short(u.restored),seq,paint:p.seq??p.heldSeq,pending:!!view?.sheet.pending});
        if(!text)continue;
        const prev=seen.get(block);
        if(prev?.text===text&&prev.n!==n){
          const move=w.layout.move;
          const [from,to]=move?.from===n?[n,prev.n]:[prev.n,n];
          const held=shown.pages[from-1]?.held;
          w.issue('double-page',{block,text:short(text),from,to,held,
            bothInView:inView&&w.visible.has(prev.n),carry:w.carry,revision:shown.revision,layout:c.appliedRev,
            delivery:move&&from===move.from&&to===move.to?w.delivery:undefined});
        }
        seen.set(block,{n,text});
      }
    }
  }
  return {canon,undo,expectTyping,inspect,check};
}
