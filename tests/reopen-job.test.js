import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paragraphJob, typesetReopen } from '../engine/checkpoint/reopen-job.js';
import { handlePeerMessage } from '../engine/checkpoint/peer-message.js';
import { fulfillWaiter, rejectWaiter } from '../engine/checkpoint/waiters.js';

function daemon() {
  const writes = [];
  const root = { send: line => writes.push(line), sendRaw: bytes => writes.push(bytes) };
  const waiters = new Map();
  const controller = new AbortController();
  const engine = { waiters, checkpoints: new Map([[0,root]]), currentJob: { galleyKey:'galley:walk' },
    _fulfill: (key, value) => fulfillWaiter(waiters, key, value),
    _reject: (key, e) => rejectWaiter(waiters, key, e),
    diagnostics: [], canonical: {}, opening: {rev:2}, mode:'structured', previewPolicy:'structured' };
  const start = () => paragraphJob(engine, root, Buffer.from('abc'), controller.signal);
  const reply = (kind, json) => handlePeerMessage(engine, root, {kind, id:writes[0].split(' ')[1], json});
  return {controller, engine, root, start, writes, reply};
}

test('paragraph JOB is disposable and cannot replace the resident walk or create a checkpoint', async () => {
  const {engine, root, start, writes, reply} = daemon();
  const job = start();
  assert.match(writes[0], /^JOB reopen-[0-9a-f-]+ -1 3 - B 0 O\n$/);
  assert.equal(writes[1].toString(), 'abc');
  reply('GALLEY', { closure:'native' });
  assert.deepEqual(await job, {closure:'native'});
  assert.equal(engine.waiters.size, 0);
  assert.equal(engine.renderPids.size, 0);
  assert.deepEqual(engine.currentJob, {galleyKey:'galley:walk'});
  assert.deepEqual([...engine.checkpoints], [[0,root]]);
  const replies = [];
  handlePeerMessage(engine, {send: s => replies.push(s)}, {kind:'CKPT', idx:-1});
  assert.deepEqual(replies, ['DIE\n']);
  assert.equal(engine.checkpoints.size, 1);
});

test('fork failure is local to the paragraph and leaves no waiter', async () => {
  const {engine,start,reply} = daemon();
  const job = start();
  reply('FORKFAIL');
  assert.equal(await job,null);
  assert.equal(engine.waiters.size,0);
  assert.equal(engine.cancelledJobIds,undefined);
});

test('expired requests retire their own pending fork, even before its pid arrives', async () => {
  const {controller,engine,start,writes,reply} = daemon();
  const job = start();
  controller.abort();
  assert.equal(await job,null);
  assert.ok(engine.cancelledJobIds.has(writes[0].split(' ')[1]));
  reply('GALLEY', {closure:'native'});
  assert.equal(engine.waiters.size,0);
  assert.equal(engine.renderPids.size,0);
});

test('a prior root, a different revision and a Build lease cannot be used', async () => {
  for (const kind of ['old','revision','lease','policy']) {
    const {engine,root,writes,controller} = daemon();
    engine.geometry = {};
    if (kind === 'lease') engine.canonical.buildLease = {};
    if (kind === 'policy') engine.previewPolicy = 'canonical-anchor';
    let calls=0;
    const outcome=await typesetReopen(engine,kind === 'old'?root:null,{signal:controller.signal,
      current:()=>++calls<=1,rev:kind==='revision'?3:2,decline:reason=>reason,saved:{jobs:[]},replay:{}});
    assert.equal(outcome,'checkpoint');
    assert.equal(writes.length,0);
  }
  // (nothing is typeset for a document this engine kept no record of)
  const {engine,controller,writes} = daemon();
  assert.equal(await typesetReopen(engine,null,{signal:controller.signal,current:()=>true,rev:2,decline:reason=>reason}),'state');
  assert.equal(writes.length,0);
});

test('synchronous send failure also retires the detached reply', async () => {
  const {root, engine, start} = daemon();
  root.sendRaw = () => { throw new Error('closed'); };
  assert.equal(await start(), null);
  assert.equal(engine.waiters.size, 0);
  assert.equal(engine.renderPids.size, 0);
  assert.equal(engine.currentJob.galleyKey, 'galley:walk');
});
