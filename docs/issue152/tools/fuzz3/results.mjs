// Recompute the report from the stored cases, without running another VM.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {generate} from './gen.mjs';
const get=file=>readFileSync(new URL(file,import.meta.url),'utf8');
const json=file=>JSON.parse(get(file));
const timing=json('timing.json');
assert.equal(timing.lost.length,0);
assert.ok(timing.ratio<=1.5);
const reviews=json('review/inputs.json');
for(const dir of ['same','review','injected']){
  const summary=json(dir+'/summary.json');
  const rows=get(dir+'/cases.jsonl').trim().split('\n').map(line=>JSON.parse(line));
  const stamp=json(dir+'/inputs.json');
  assert.deepEqual(stamp,dir==='same'?reviews.slice(0,2).concat(reviews.slice(0,2)):reviews);
  assert.deepEqual(summary.changedDuringRun,[]);
  assert.equal(rows.length,summary.count);
  const counts={},totals={},ram={},failures={},added={};
  const inc=(x,k)=>x[k]=(x[k]??0)+1;
  let union=0,both=0,changes=0,steps=0,exact=0,first=0,mid=0,last=0;
  for(const [j,r] of rows.entries()){
    assert.equal(r.index,j+summary.start);
    assert.deepEqual(r.events,generate(summary.seed,r.index,summary.mode));
    const gib=r.events.find(x=>x.startsWith('ram:'))?.split(':')[1];
    if(r.events[0].startsWith('pages:'))inc(ram,gib);
    if(r.coverage.includes('canonical-all')||r.coverage.includes('exact-all'))exact++;
    const codes=new Set(r.newOnlySymptom.map(s=>s.code));
    for(const code of codes)inc(counts,code);
    if(codes.size)changes++;
    if(codes.has('css-blank')||codes.has('scroll-blank'))union++;
    if(codes.has('budget-display')||codes.has('scroll-stalled'))inc(failures,gib);
    if(dir==='injected'){
      const fault=r.events.find(e=>e.startsWith('fault:'));
      const [,field,page]=fault.split(':');
      const e=r.newOnlySymptom.find(s=>s.code==='canonical-mismatch')?.evidence;
      assert.equal(e?.page,+page);
      assert.notEqual(e.actual[field],e.expected[field]);
      inc(added,field);
      if(+page===1)first++;else if(+page===+r.events[0].split(':')[1])last++;else mid++;
    }
    inc(totals,r.category);
    steps+=r.newOnlySymptom.length;
    if(r.category==='bothFail'){
      if(codes.size)both++;
      const diff=r.testSteps.filter(s=>!r.baseSteps.some(b=>b.code===s.code&&b.step===s.step));
      assert.deepEqual(diff,r.newOnlySymptom);
    }
  }
  assert.deepEqual(counts,summary.types);
  for(const k in totals)assert.equal(totals[k],summary[k]);
  assert.equal(changes,summary.newOnlySymptom);
  assert.equal(both,summary.bothFailWithNew);
  assert.equal(steps,summary.symptomSteps);
  if(dir==='same'){
    assert.ok(summary.count>=2048);
    assert.equal(summary.different+summary.baseOnly+changes,0);
  }
  if(dir==='review'){
    for(const k of ['css-blank','pending-scroll','matched-move','matched-dest','second-paragraph',
       'pending-undo','typing-blocked','parked-over','decoded-stall','both-fail-step'])
      assert.ok(summary.examples[k],k);
  }
  for(const [goal,ex] of Object.entries(summary.examples)){
    const events=JSON.parse(get(dir+'/'+ex.file).match(/await replay\((\[.*?\]),/)[1]);
    const source=rows[ex.index-summary.start].events;
    let at=-1;
    for(const e of events){
      at=source.indexOf(e,at+1);
      assert.ok(at>=0);
    }
    assert.equal(events.length,ex.reduced);
    console.log(dir,goal,ex.index,source.length,'->',events.length,ex.category);
  }
  console.log(JSON.stringify({dir,ram,failures,exact,union,added,first,mid,last,
    msPerSequence:summary.msPerSequence,relative:summary.msPerSequence/timing.v2,
    includingShrink:summary.msIncludingShrink/timing.v2}));
}
