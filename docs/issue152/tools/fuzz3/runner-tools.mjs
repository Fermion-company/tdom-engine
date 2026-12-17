import {compare} from './drive4.mjs';

// Only the explicitly labelled sensitivity experiment mutates the test
// decoder. Never modify a source file or the independently generated oracle.
export function sensitivity(all) {
  return {...all,pair(events){
    const [base,test]=all.pair(events);
    const [,field,where]=events.find(e=>e.startsWith('fault:')).split(':');
    return [base,{...test,viewer(w){
      const frame=test.viewer(w);
      return {...frame,commit(images,near){
        const image=images[where-1];
        if(field==='text')image.text='WRONG';
        if(field==='page')image.page=image.page%images.length+1;
        if(field==='rev')image.rev--;
        return frame.commit(images,near);
      }};
    }}];
  }};
}

export function witnesses(r){
  const names=new Set();
  for(const {code,evidence:e} of r.newOnlySymptom){
    names.add(code);
    if(r.category==='bothFail'&&r.base.issues[code])names.add('both-fail-step');
    if(code==='double-page'&&e.carry&&e.held&&e.bothInView&&e.delivery)names.add('matched-'+e.delivery);
    if(code==='line-bounce'&&e.multi&&e.block.endsWith('b3')&&e.baselines.length===3&&e.baselines[1]>e.baselines[0]&&Math.abs(e.baselines[2]-e.baselines[0])<=0.5)names.add('second-paragraph');
    if(code==='scroll-blank'&&e.page>=3&&e.policy==='structured'&&e.waiting&&!e.canonical)names.add('pending-scroll');
    if(code==='undo-resurrected'&&e.pending)names.add('pending-undo');
    if(code==='budget-display'&&e.parkedInk&&e.ink>e.parkedInk&&e.total-e.reserved>e.limit)
      names.add('parked-over');
    if(code==='scroll-stalled'&&e.pages.some(p=>p.decoded&&!p.drawn))names.add('decoded-stall');
    if(code==='canonical-mismatch'){
      for(const prop of ['text','page','rev'])if(e.actual&&e.actual[prop]!==e.expected[prop])names.add('wrong-'+prop);
    }
  }
  return names;
}
const prefer={'scroll-blank':'pending-scroll','double-page':'matched-move','budget-display':'parked-over','line-bounce':'second-paragraph',
  'undo-resurrected':'pending-undo','scroll-stalled':'decoded-stall','canonical-mismatch':'wrong-text'};
export function selectExamples(candidates,fault){
  const keep=new Map();
  for(const [key,row] of candidates){
    if(fault&&!key.startsWith('wrong-'))continue;
    if(candidates.has(prefer[key]))continue;
    if(key==='blank'&&candidates.get('css-blank')?.index===row.index)continue;
    keep.set(key,row);
  }
  return keep;
}

// Minimise by deleting contiguous chunks, then individual operations to a
// fixed point. Keep the book and machine configuration of the original walk.
export function reducer(all) {
  const cache=new Map();
  async function signature(events){
    const key=events.join(' ');
    if(!cache.has(key)){
      const r=await compare(all,events);
      cache.set(key,witnesses(r));
    }
    return cache.get(key);
  }
  return {cache,async reduce(events,goal){
    let best=events;
    const fixed=events.findIndex(e=>! /^(pages|ram|memory|height|policy|ids|cost|fault):/.test(e));
    for(let width=Math.floor((events.length-fixed)/2);width>=1;width=Math.floor(width/2)){
      for(let i=fixed;i+width<=best.length;){
        const smaller=best.slice(0,i).concat(best.slice(i+width));
        if(smaller.includes('open')&&(await signature(smaller)).has(goal)){
          best=smaller;i=fixed;
        }else i++;
      }
    }
    return best;
  }};
}
