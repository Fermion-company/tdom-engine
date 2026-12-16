import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {targets,compare} from './drive4.mjs';
import {viewerCode} from './viewer3.mjs';
import {tree} from './source.mjs';
import {sensitivity} from './runner-tools.mjs';
const dirs=process.argv.slice(2).map(p=>resolve(p));
assert.equal(dirs.length,4);
const all=await targets(dirs);
const raw=tree(dirs[2]);
function editViewer(a,b) {
  const viewer=viewerCode((file,missing)=>raw(file,missing).replace(a,b));
  return {pair(events){const [base,target]=all.pair(events);return [base,{...target,viewer}];}};
}
function wrap(change) {
  return {pair(events){
    const [base,test]=all.pair(events);
    return [base,{...test,viewer(w){const frame=test.viewer(w);return {...frame,...change(frame,w)};}}];
  }};
}
async function check(label,events,code,fixture=all) {
  const r=await compare(fixture,events.split(' '));
  if(code)assert.ok(r.newOnlySymptom.some(s=>s.code===code),label+' '+JSON.stringify(r.test.issues));
  else assert.equal(r.category,'bothPass',label+' '+JSON.stringify(r.test.issues));
  console.log(label,r.category,code??'-');
  return r;
}
// Legacy sensitivity. Reproduce a real v2 rollback on the baseline as well.
const rollback='tabs:many ram:4 memory:8 type:本 save open type:本 decode tick:1500 tick:4000 request:1 decode:fail tick:2600 foot:X read foot:Y delete type:字 lose delete reconnect type:字 reconnect undo newline type:Q type:P type:Q drop:reopen-end finish delete read decode:fail decode tick:500 drop:update foot:Y decode decode';
const r=await compare(all,rollback.split(' '));
assert.ok(r.base.issues.rollback);
console.log('r11fulla-009-normal #182',r.category,r.base.issues.rollback);
await check('hide sheet','open type:Q decode','blank',
  editViewer('.page svg { display: block;', '.page svg { display: none;'));
await check('lose boot','open decode finish','stalled',wrap(f=>({inspect(){return {...f.inspect(),waiting:true};}})));
await check('lose paths','open type:Q decode newline','exposed-build',
  editViewer('else this.hold(page);','else this.unmask(page, entry);'));
await check('partial commit','open type:Y decode exact:move finish advance math:Z type:字 drop:update','double-page',
  editViewer('if (docResync.backing?.blocks(committing, stages, sight))','if (false)'));
const exact='type:Z open decode exact:move finish';
await check('exact control',exact);
const wrong=await check('observer-check WRONG',exact,'canonical-mismatch',
  wrap(f=>({exactReady(){f.exactReady('WRONG');}})));
assert.equal(wrong.test.final[0],'WRONG');
assert.ok(wrong.test.issues['final-display']);
for(const field of ['page','text','rev'])for(const page of [1,3,6]){
  const r=await check('decoder '+field+' p'+page,'pages:6 fault:'+field+':'+page+' open decode finish','canonical-mismatch',sensitivity(all));
  assert.equal(r.test.issues['canonical-mismatch'].evidence.page,page);
}
await check('structured','pages:3 policy:structured open decode wait:all finish');
await check('CSS exemption','pages:3 policy:shipping-exact open decode wait:all finish',null,
  editViewer('.is-opaque-document .page svg,','.is-opaque-document .page svg:not([data-opening-hold]),'));
for(const event of ['move','dest']){
  const s='pages:3 open decode write:1:0:X wait:1 finish drain '+event+':1:2:0 paint:1';
  const r=await check('matched '+event,s,'double-page');
  assert.equal(r.test.issues['double-page'].evidence.carry,true);
  const miss=await check('mismatched '+event,'ids:miss '+s);
  assert.ok(miss.test.coverage.includes('carry-miss'));
}
const input='pages:7 ids:miss height:800 open decode write:1:0:X wheel:7 decode wait:1 finish drain canon:near write:7:0:X drain write:7:0:X drain write:7:0:X drain';
const blocked=await check('near pages',input,'typing-blocked');
assert.equal(blocked.newOnlySymptom.filter(s=>s.code==='typing-blocked').length,3);
await check('all pages',input.replace('canon:near','canon:all'));
const undo='pages:4 height:800 open decode write:1:0:X wheel:2 decode undo write:2:0:Q hold-worker write:2:0:T wheel:1';
await check('pending worker',undo,'undo-resurrected');
await check('worker ready',undo.replace('hold-worker ',''));
const dense='pages:3 height:800 ram:2 memory:2 open decode dense:1:0:1200 wheel:2 decode undo dense:2:0:1200 wheel:3 decode tick:900';
const cost=await check('decoded but waiting',dense,'scroll-stalled');
assert.ok(cost.newOnlySymptom.some(s=>s.code==='budget-display'&&s.evidence.parkedInk&&s.evidence.ink>s.evidence.parkedInk&&!s.evidence.reserved));
for(const gib of [8,16])await check('headroom '+gib,dense.replace('ram:2 memory:2','ram:'+gib+' memory:'+gib));
assert.deepEqual(all.changed(),[]);
console.log('OK');
