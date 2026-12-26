import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReopenSession } from '../engine/reopen-session.js';
import { OpenRequestCache } from '../engine/open-request-cache.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

// (the kept paper shows a text none of these type: every text sent differs from it)
function preview() {
  const events = [], jobs = [];
  const paper = { source: 'paper', papers: [{ w: 600, h: 800 }], pageCount: 1, close() { this.closed = true; },
    patchesFor(source, seq) { return new Promise(resolve => jobs.push({ source, seq, resolve })); } };
  const session = new ReopenSession({ stream: 'a', epoch: 1, rev: 5, publish: event => events.push(event) });
  session.prepare = async () => paper;
  const send = (seq, source, stream = 'a') => session.receive({ stream, seq, source });
  return { session, paper, events, jobs, send };
}

test('separate opening requests retain their final result and failure', async () => {
  const cache = new OpenRequestCache();
  let resume, sent = false;
  const result = cache.run('a', 'first', () => new Promise(resolve => { resume = resolve; }));
  const edit = result.then(() => { sent = true; });
  await assert.rejects(cache.run('b', 'other', () => { throw new Error('bad lease'); }), /bad lease/);
  assert.equal(sent, false);
  resume('final');
  await edit;
  assert.equal(await cache.run('a', 'first', () => 'again'), 'final');
  assert.equal(await cache.run('b', 'other', () => 'retry'), 'retry');
});

test('coalesce the latest text without accepting or editing the authoritative stream', async () => {
  const { session, events, send, jobs } = preview();
  assert.ok(await send(0, 'base'));
  assert.ok(await send(1, 'base1'));
  assert.ok(await send(2, 'base12'));
  assert.equal(await send(3, 'wrong', 'other'), false);
  assert.equal(await send(1, 'old'), false);
  assert.equal(jobs.length, 1);
  jobs[0].resolve(['old']);
  await turn();
  assert.equal(jobs[1].source, 'base12');
  jobs[1].resolve(['new']);
  await turn();
  assert.deepEqual(events.filter(e => e.surface?.patch).map(e => e.surface.seq), [2]);
  session.close();
});

test('handoff is finite and cannot be extended by unrelated background work', async () => {
  const { session, send, events, jobs, paper } = preview();
  await send(0, 'latest');
  session.opened('old');
  assert.ok(session.resident);
  session.close();
  session.close();
  jobs[0].resolve(['late']);
  await turn();
  assert.equal(paper.closed, true);
  assert.equal(session.surface(), null);
  assert.equal(events.filter(e => e.kind === 'reopen-end').length, 1);
  assert.equal(await send(1, 'late'), false);
});

test('child input invalidates the entire mirror and late pixels cannot restore it', async () => {
  const { session, send, jobs, events } = preview();
  await send(0, 'root');
  assert.equal(await send(1, null), false);
  jobs[0].resolve(['old']);
  await turn();
  assert.equal(session.surface(), null);
  assert.equal(events.at(-1).kind, 'reopen-end');
  assert.deepEqual([events.at(-2).surface.seq, events.at(-2).surface.pending, events.at(-2).surface.patch], [1, false, undefined]);
});

test('viewer errors cannot reject a completed open or delay the next document', async () => {
  const { session, send, paper } = preview();
  session.publish = () => { throw new Error('disconnected'); };
  assert.ok(await send(0, 'source'));
  assert.doesNotThrow(() => session.opened('source'));
  assert.equal(paper.closed, true);
});

test('a sealed prefix cannot complete an outstanding two-edit handoff', async () => {
  const { session, send, events } = preview();
  await send(1, 'X');
  await send(2, 'XY');
  session.opened('');
  session.seal(1);
  session.close();
  assert.equal(events.some(e => e.kind === 'reopen-end'), false);
  session.seal(2);
  session.close();
  assert.equal(events.at(-1).kind, 'reopen-end');
  assert.equal(session.surface(), null);
});

test('a cancelled mirror releases its images but keeps the prefix guard until the undo', async () => {
  const { session, send, events, paper } = preview();
  await send(0, 'base');
  await send(1, 'baseX');
  await send(2, null);
  assert.equal(paper.closed, true);
  assert.equal(events.at(-1).waiting, true);
  session.seal(1);
  session.close();
  assert.equal(session.resident, true);
  session.seal(2);
  session.close();
  assert.equal(events.at(-1).waiting, false);
  assert.equal(events.at(-1).through, 2);
});

test('compact spans refer to the immutable opening snapshot, not the previous edit', async () => {
  const { session, send } = preview();
  session.base = 'abcdef';
  await send(1, { start: 1, end: 3, text: 'X' });
  assert.equal(session.source, 'aXdef');
  await send(2, { start: 2, end: 3, text: 'Y' });
  assert.equal(session.source, 'abYdef');
  assert.equal(await send(3, { start: 2, end: 8, text: 'Z' }), false);
  assert.equal(session.surface(), null);
});

test('expiry during a long open does not invent an unacknowledgeable stream edit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const seq of [0, 2]) {
    const { session, send, events } = preview();
    await send(seq, 'current');
    t.mock.timers.tick(120001);
    assert.equal(session.surface(), null);
    assert.deepEqual([events.at(-2).surface.seq, events.at(-2).surface.pending, events.at(-2).surface.patch], [seq, false, undefined]);
    assert.equal(events.at(-1).through, seq);
    session.opened('current');
    session.seal(seq);
    session.close();
    assert.ok(!session.resident);
  }
});

test('a live host can renew a slow open, without producing a preview or moving its prefix', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, send, events } = preview();
  await send(0, 'base');
  const count = events.length;
  t.mock.timers.tick(100000);
  assert.equal(await session.receive({ stream: 'other', keepalive: true }), false);
  assert.ok(await session.receive({ stream: 'a', keepalive: true }));
  t.mock.timers.tick(30000);
  assert.equal(events.length, count);
  assert.equal(session.surface().seq, 0);
  session.opened('base');
  assert.equal(events.at(-1).through, 0);
  assert.equal(await session.receive({ stream: 'a', keepalive: true }), false);
});

test('a text still waiting for the saved paper reads as owed, not as settled without a patch', async () => {
  const events = [];
  let resolve;
  const paper = { source: 'base', papers: [{ w: 600, h: 800 }], pageCount: 1, close() {},
    patchesFor: () => new Promise(() => {}) };
  const session = new ReopenSession({ stream: 'a', epoch: 1, rev: 5, publish: event => events.push(event) });
  session.prepare = () => new Promise(r => { resolve = r; });
  const sent = session.receive({ stream: 'a', seq: 2, source: 'base12' });
  // (the frame's /doc poll during the load forwards this surface; the host
  // ignores later news of a seq it was told had settled)
  const { seq, pending, patch } = session.surface();
  assert.deepEqual([seq, pending, patch], [2, true, undefined]);
  resolve(paper);
  assert.ok(await sent);
  assert.deepEqual(events.map(e => [e.surface.seq, e.surface.pending]), [[2, true]]);
  session.abort();
});

test('a chapter gone to while the book opens with another shows what is typed until its own pages are there', async () => {
  const events = [], last = () => events.filter(e => e.kind === 'opening-patch').at(-1)?.surface;
  const paper = { saved: { paper: { pdf: 'build' } }, papers: [], lead() {}, close() {}, rows: async () => ({ reason: 'blocks' }) };
  const session = new ReopenSession({ stream: 'a', epoch: 1, rev: 5, base: 'root', file: '/b/main.tex', cwd: '/b',
    publish: event => events.push(event), book: { stand() {}, sheets: { open: async () => paper, close() {} } } });
  const made = { page: 7, rows: [{ y: 1 }], size: { w: 10, h: 20 } };
  await session.receive({ stream: 'a', seq: 0, source: 'root', proof: { pdf: 'build' } });
  await session.receive({ stream: 'a', seq: 1, source: 'root', others: [{ path: '/b/two.tex', open: 'was', text: 'was typed' }] });
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(session.outcome.result, 'blocks');
  session.show(made);
  assert.equal(last().patch, undefined, 'still the opening\'s own turn');
  session.opened('root');
  session.show(made);
  const { seq, patch, pdf, pending, reset } = last();
  assert.deepEqual({ patch, pdf, pending, reset }, { patch: { page: 7, rows: made.rows }, pdf: 'build', pending: false, reset: false });
  assert.ok(seq > 1, 'a later one than the last the host has');
  // (what the opening held is given up; the paper on screen is the same)
  session.release();
  assert.deepEqual(session.surface().patch, patch);
  session.show({ page: null, rows: [], size: null });
  assert.equal(last().reset, true);
  assert.ok(last().seq > seq);
  session.seal(session.through);
  session.close();
  assert.equal(session.surface(), null);
  // (the edit is through, the pages are not on screen yet)
  const until = last().seq;
  session.show(made);
  assert.ok(last().patch.page === 7 && last().seq > until);
  session.over = true;
  const told = events.length;
  session.show(made);
  assert.equal(events.length, told);
});
