import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { eventViewer, pageList } from './helpers/provisional-viewer.js';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const reset = readFileSync(new URL('../web/reset-coordinator.js', import.meta.url), 'utf8');
const span = (a, b) => app.slice(app.indexOf(a), app.indexOf(b, app.indexOf(a)));
const replace = (page, text) => ({ type: 'replace-page', displayList: pageList(page, [{ op: 'glyphs', src: 'b1', text }]) });
const doc = (extra = {}) => ({
  documentEpoch: 2, boot: 'server', layoutRev: 5, layoutSrcRev: 2, source: 'base',
  report: { rev: 5, srcRev: 2 }, pages: [pageList(1)], ...extra,
});
const update = (rev, srcRev, patches, pageCount = 1) => ({
  kind: 'update', report: { rev, srcRev, patches, stats: { pageCount } },
});

function viewer(t) {
  const v = eventViewer([]);
  const timers = new Map();
  const reads = [], synced = [], reports = [];
  Object.assign(v, {
    AbortController, shipWaveBatch: null, serverBootId: 'server', bootComplete: true, reads, synced, reports,
    navigator: { deviceMemory: 1 }, window: { parent: { postMessage() {} } }, embedActivationId: 'live',
    embeddedViewport() {}, cancelDirectOpenings() {}, cancelObsoleteOpaqueBatches() {},
    deferredDirectPresentationCommits: new Set(), directEditRevisits: [], shipGlyphCache: new Map(),
    statusEl: {}, editor: {}, outerBeforeEl: {}, outerAfterEl: {}, syncEditorHighlight() {},
    syncCanonical() { synced.push(v.appliedSrcRev); }, renderInspector(r) { reports.push(r.rev); },
    setMode(mode) { v.mode = mode; }, rememberOutlines() {},
    EventSource: class { constructor() { v.stream = this; } close() {} },
    fetch(url, { signal }) {
      assert.equal(url, '/doc');
      return new Promise(resolve => reads.push({ signal, answer: d => resolve({ ok: true, json: async () => d }) }));
    },
    setTimeout(fn) { timers.set(fn, fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    retry() { assert.equal(timers.size, 1); const [fn] = timers.keys(); timers.delete(fn); fn(); },
  });
  v.pagesEl.append = () => {};
  vm.runInContext(reset + '\ndocumentReset = new window.TdomDocumentResetCoordinator({ hostRequired: true });\n' +
    span('function holdBootEvent', '// ---------------------------------------------------------------- pages') +
    span('const streamLists = new Map();', '\nopenEventStream();') + '\nopenEventStream();', v);
  v.send = msg => v.stream.onmessage({ data: JSON.stringify({ documentEpoch: 2, ...msg }) });
  v.start = epoch => {
    v.send({ kind: 'reset-pending', documentEpoch: epoch });
    v.send({ kind: 'reset', documentEpoch: epoch });
    v.documentReset.acknowledge(epoch);
    v.maybeAdoptCompletedReset(epoch);
  };
  v.stream.onopen();
  v.start(2);
  t.after(v.teardown);
  return v;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('one reset read replays the uncovered reports and lists in order before readiness', async t => {
  const v = viewer(t);
  v.maybeAdoptCompletedReset(2);
  v.send({ kind: 'source-edit-location', srcRev: 2 });
  v.send(update(5, 2, [replace(1, 'covered')]));
  v.send(update(6, 3, [replace(1, 'edited')]));
  v.send({ kind: 'patches', rev: 7, srcRev: 3, patches: [replace(2, 'added')], pageCount: 2 });
  assert.equal(v.bootComplete, false);
  assert.deepEqual(v.reports, []);
  v.reads[0].answer(doc({ canonical: { id: 1, rev: 2, pageCount: 1 } }));
  await settle();
  assert.equal(v.reads.length, 1);
  assert.deepEqual(v.reports, [5, 6]);
  assert.deepEqual(v.synced, [3]);
  assert.equal(v.appliedRev, 7);
  assert.equal(v.provisionalDisplayLists.get(1).commands[0].text, 'edited');
  assert.equal(v.provisionalDisplayLists.get(2).commands[0].text, 'added');
  assert.equal(v.bootComplete, true);
});

test('a cut covered by the snapshot still decodes the next cut, even before its report', async t => {
  const v = viewer(t);
  const cut = (rev, srcRev, commands) => v.send({ kind: 'patches', rev, srcRev,
    patches: [{ type: 'replace-page', displayList: pageList(1, commands) }], pageCount: 1 });
  cut(5, 2, { n: 1, all: replace(1, 'old').displayList.commands });
  cut(7, 3, { n: 2, base: 1, of: 1, head: 0, tail: 0, mid: replace(1, 'new').displayList.commands });
  v.send(update(6, 3, [replace(1, 'earlier')]));
  v.reads[0].answer(doc({ report: { rev: 4, srcRev: 2 } }));
  await settle();
  assert.deepEqual(v.reports, [4, 6]);
  assert.equal(v.provisionalDisplayLists.get(1).commands[0].text, 'new');
  assert.equal(v.reads.length, 1);
});

for (const [why, interrupt] of [
  ['reconnect', v => v.stream.onopen()],
  ['missing revision', v => v.send(update(7, 3, []))],
  ['patch without its report', v => v.send({ kind: 'patches', rev: 6, srcRev: 3, patches: [] })],
  ['missing source', v => v.send(update(6, 4, []))],
  ['overflow', v => v.send(update(6, 3, [replace(1, 'x'.repeat(2 ** 20))]))],
  ['bad cut', v => v.send({ kind: 'patches', rev: 6, srcRev: 2, patches: [
    { type: 'replace-page', displayList: pageList(1, { n: 3, base: 2, of: 1 }) }] })],
  ['between source and report', () => ({ layoutSrcRev: 3 })],
  ['previous server', () => ({ boot: 'previous' })],
]) test('one retry without publishing an obsolete base after ' + why, async t => {
  const v = viewer(t);
  const override = interrupt(v);
  v.reads[0].answer(doc(override));
  await settle();
  assert.deepEqual(v.reports, []);
  assert.equal(v.bootComplete, false);
  v.maybeAdoptCompletedReset(2);
  assert.equal(v.reads.length, 1);
  v.retry();
  v.reads[1].answer(doc({ layoutRev: 8, layoutSrcRev: 4, report: { rev: 8, srcRev: 4 } }));
  await settle();
  assert.deepEqual(v.reports, [8]);
  assert.equal(v.reads.length, 2);
});

test('a newer reset cancels the old reader and drops its delayed answer and buffered edits', async t => {
  const v = viewer(t);
  v.send(update(6, 3, []));
  v.start(3);
  assert.ok(v.reads[0].signal.aborted);
  v.reads[1].answer(doc({ documentEpoch: 3 }));
  await settle();
  v.reads[0].answer(doc());
  await settle();
  assert.deepEqual(v.reports, [5]);
  assert.equal(v.documentReset.adoptedEpoch, 3);
});

test('a pending mapping does not split the read or publish an older opaque generation', async t => {
  const v = viewer(t);
  let release;
  v.ensurePresentedDomSnapshot = () => new Promise(resolve => { release = resolve; });
  v.reads[0].answer(doc({ mode: 'opaque', canonical: { id: 1, rev: 2, pageCount: 1 } }));
  await settle();
  v.send({ kind: 'reset' });
  v.send(update(6, 3, [replace(1, 'structured again')]));
  assert.equal(v.reads.length, 1);
  assert.equal(v.bootComplete, false);
  release();
  await settle();
  assert.deepEqual(v.synced, [3]);
  assert.equal(v.mode, 'structured');
  assert.equal(v.provisionalDisplayLists.get(1).commands[0].text, 'structured again');
});

test('an old tail is not restored by a covered event after a shrink', async t => {
  const v = viewer(t);
  v.send(update(6, 3, [replace(1, 'shorter'), { type: 'remove-pages', from: 2 }]));
  v.send({ kind: 'patches', rev: 5, srcRev: 2, pageCount: 2, patches: [replace(2, 'obsolete')] });
  v.reads[0].answer(doc({ pages: [pageList(1), pageList(2)] }));
  await settle();
  assert.deepEqual([...v.provisionalDisplayLists.keys()], [1]);
  assert.deepEqual(v.reports, [5, 6]);
});

test('recovery does not compete with boot, and teardown retires a pending answer', async t => {
  const v = viewer(t);
  vm.runInContext('docResync.unknown = true; pumpDocResync()', v);
  assert.equal(v.reads.length, 1);
  v.teardown();
  assert.ok(v.reads[0].signal.aborted);
  v.reads[0].answer(doc());
  await settle();
  assert.deepEqual(v.reports, []);
});

function openingViewer(t, guarded = false) {
  const v = viewer(t);
  v.window.TdomReopenView = class {
    constructor(sheet) { this.sheet = sheet; v.ensureShell(1); }
    update(sheet) { this.sheet = sheet; }
    close() { this.closed = true; }
  };
  const sheet = { stream: 'first', epoch: 2, rev: 2, seq: 0, w: 600, h: 800 };
  v.reads[0].answer({ documentEpoch: 2, boot: 'server', guarded, reopen: sheet });
  return { v, sheet };
}

test('edits outrunning the opening sheet replay, then one resident read takes over', async t => {
  const { v, sheet } = openingViewer(t);
  v.send({ kind: 'reopen', sheet: { ...sheet, seq: 1 } });
  await settle();
  const view = vm.runInContext('docResync.reopen', v);
  const page = v.pageDivs.get(1);
  assert.equal(view.sheet.seq, 1);
  v.send({ kind: 'reset' });
  v.send(update(6, 2, [replace(1, 'old')]));
  assert.deepEqual(v.reports, []);
  v.send({ kind: 'reopen-end' });
  assert.equal(v.reads.length, 2);
  v.reads[1].answer(doc({ report: { rev: 7, srcRev: 3 }, layoutRev: 7, layoutSrcRev: 3 }));
  await settle();
  assert.equal(view.closed, true);
  assert.notEqual(v.pageDivs.get(1), page);
  assert.deepEqual(v.reports, [7]);
  v.send({ kind: 'reopen', sheet: { ...sheet, seq: 2 } });
  assert.equal(view.sheet.seq, 1);
});

test('reconnecting after a lost handoff fetches the resident document', async t => {
  const { v } = openingViewer(t);
  await settle();
  v.stream.onopen();
  assert.equal(v.reads.length, 2);
  v.reads[1].answer(doc());
  await settle();
  assert.equal(vm.runInContext('docResync.reopen', v), null);
  assert.deepEqual(v.reports, [5]);
});

test('a different document retires the opening view even before the reset ack', async t => {
  const { v } = openingViewer(t);
  await settle();
  const view = vm.runInContext('docResync.reopen', v);
  v.send({ kind: 'reset-pending', documentEpoch: 3 });
  assert.equal(view.closed, true);
  v.send({ kind: 'reopen-end' });
  assert.equal(v.reads.length, 1);
});

test('resident shells keep the page in view when removing the opening paper resets scroll', async t => {
  const { v } = openingViewer(t);
  await settle();
  const el = v.pagesEl;
  const shell = v.ensureShell;
  v.ensureShell = n => {
    const page = shell(n);
    page.getBoundingClientRect = () => ({ top: (n - 1) * 820 - el.scrollTop, height: 800 });
    return page;
  };
  v.ensureShell(1);
  v.ensureShell(2);
  el.getBoundingClientRect = () => ({ top: 0, height: 500, bottom: 500 });
  el.scrollTop = 870;
  Object.defineProperty(el, 'textContent', { set() { el.scrollTop = 0; } });
  v.send({ kind: 'reopen-end' });
  v.reads[1].answer(doc({ pages: [pageList(1), pageList(2)] }));
  await settle();
  assert.equal(v.pageDivs.get(2).getBoundingClientRect().top, -50);
});

test('a guarded resident read needs the right stream and the complete applied prefix', async t => {
  const v = viewer(t);
  const sheet = { stream: 'ticket', epoch: 2, rev: 2, seq: 2, w: 600, h: 800 };
  v.window.TdomReopenView = class {
    constructor(sheet) { this.sheet = sheet; v.ensureShell(1); }
    close() { this.closed = true; }
  };
  v.reads[0].answer({ documentEpoch: 2, boot: 'server', guarded: true, reopen: sheet });
  await settle();
  const view = vm.runInContext('docResync.reopen', v);
  v.send({ kind: 'reopen-end', stream: 'other', through: 2 });
  assert.equal(v.reads.length, 1);
  v.send({ kind: 'reopen-end', stream: 'ticket', through: 2, waiting: true });
  for (const handoff of [undefined, { stream: 'other', through: 3 }, { stream: 'ticket', through: 1 }]) {
    v.reads.at(-1).answer(doc({ handoff }));
    await settle();
    assert.ok(!view.closed);
    assert.deepEqual(v.reports, []);
    v.retry();
  }
  v.reads.at(-1).answer(doc({ handoff: { stream: 'ticket', through: 2 } }));
  await settle();
  assert.equal(view.closed, true);
  assert.deepEqual(v.reports, [5]);
});

test('a dropped end notification still gives the complete resident snapshot on settlement', async t => {
  const { v } = openingViewer(t);
  await settle();
  v.send({ kind: 'opening-settled' });
  assert.equal(v.reads.length, 2);
  v.reads[1].answer(doc());
  await settle();
  assert.equal(vm.runInContext('docResync.reopen', v), null);
  assert.deepEqual(v.reports, [5]);
});

test('keep a confirmed row during font loading only on its actual resident page', t => {
  const v = viewer(t);
  const source = { file: 'root', start: 0, end: 8 };
  const row = { source, text: 'alpha訳注', lines: [{ y: 24, text: 'alpha訳注' }] };
  const sheet = { stream: 'a', seq: 2, rev: 2, patches: [{ page: 1, rows: [row] }] };
  const commands = ['alpha', '訳注'].map(text => ({ op: 'glyphs', text, src: 'body', line: 1, y: 24 }));
  const current = doc({ source: 'alpha 訳注', report: { srcRev: 4 },
    handoff: { stream: 'a', through: 2, matchingRev: 4, origins: [{ ...source, id: 'body' }] },
    pages: [pageList(1, commands), pageList(2)] });
  assert.equal(v.canCarryOpeningRows(current, sheet), true);
  for (const change of [{ line: 2 }, { y: 25 }, { src: 'other' }, { text: 'unrelatedalpha訳注other' }]) {
    const lines = [commands[0], { ...commands[1], ...change }];
    assert.equal(v.canCarryOpeningRows({ ...current, pages: [pageList(1, lines)] }, sheet), false);
  }
  for (const change of [{ start: 1 }, { end: 7 }, { file: 'child' }]) {
    const origins = [{ ...source, ...change, id: 'body' }];
    assert.equal(v.canCarryOpeningRows({ ...current, handoff: { ...current.handoff, origins } }, sheet), false);
  }
  assert.equal(v.canCarryOpeningRows({ ...current, pages: [pageList(1), pageList(2, commands)] }, sheet), false);
  assert.equal(v.canCarryOpeningRows({ ...current, report: { srcRev: 5 } }, sheet), false);
  assert.equal(v.canCarryOpeningRows(current, { ...sheet, seq: 1 }), false);
  assert.equal(v.canCarryOpeningRows({ ...current, canonical: { error: 'stale' } }, sheet), false);
});

test('reset overtaking the initial sheet read is a resident fence even with no end or settle event', async t => {
  const v = viewer(t);
  v.window.TdomReopenView = class {
    constructor(sheet) { this.sheet = sheet; v.ensureShell(1); }
    close() {}
  };
  v.send({ kind: 'reset-pending', documentEpoch: 3 });
  v.documentReset.acknowledge(3);
  const sheet = { epoch: 3, rev: 2, seq: 0, stream: 'next' };
  v.send({ kind: 'reopen', documentEpoch: 3, sheet });
  assert.equal(v.reads.length, 2);
  v.send({ kind: 'reset', documentEpoch: 3 });
  v.reads[1].answer({ documentEpoch: 3, boot: 'server', guarded: true, reopen: sheet });
  await settle();
  assert.equal(v.reads.length, 3);
  v.reads[2].answer(doc({ documentEpoch: 3, handoff: { stream: 'next', through: 0 } }));
  await settle();
  assert.equal(vm.runInContext('docResync.handoff', v), null);
  assert.deepEqual(v.reports, [5]);
});

test('a later reset supersedes an unread pending document even when reset-pending was lost', async t => {
  const v = viewer(t);
  v.start(3);
  const pending = v.reads.at(-1);
  v.send({ kind: 'reset', documentEpoch: 4 });
  assert.equal(pending.signal.aborted, true);
  assert.equal(v.documentReset.pending.epoch, 4);
  v.documentReset.acknowledge(4);
  v.maybeAdoptCompletedReset(4);
  pending.answer(doc({ documentEpoch: 3 }));
  v.reads.at(-1).answer(doc({ documentEpoch: 4 }));
  await settle();
  assert.equal(v.documentReset.adoptedEpoch, 4);
  assert.deepEqual(v.reports, [5]);
});

test('a reconnect snapshot that overtook the reset is reconciled with the late stream', async t => {
  const { v } = openingViewer(t);
  await settle();
  v.stream.onopen();
  v.reads.at(-1).answer(doc({ documentEpoch: 3 }));
  await settle();
  v.documentReset.acknowledge(3);
  v.maybeAdoptCompletedReset(3);
  v.reads.at(-1).answer(doc({ documentEpoch: 3 }));
  await settle();
  const count = v.reads.length;
  v.send({ kind: 'reset', documentEpoch: 3 });
  await settle();
  assert.equal(v.reads.length, count + 1);
  v.reads.at(-1).answer(doc({ documentEpoch: 3, layoutRev: 7, layoutSrcRev: 3,
    report: { rev: 7, srcRev: 3 }, pages: [replace(1, 'current').displayList] }));
  await settle();
  assert.equal(v.appliedSrcRev, 3);
  v.send({ kind: 'opening-settled', documentEpoch: 3 });
  assert.equal(v.reads.length, count + 1);
});

test('settlement cannot certify an in-flight resident read missing the last source update', async t => {
  const { v } = openingViewer(t);
  await settle();
  v.stream.onopen();
  v.send(update(6, 3, []));
  v.send({ kind: 'opening-settled', srcRev: 4 });
  v.reads[1].answer(doc());
  await settle();
  assert.deepEqual(v.reports, []);
  v.retry();
  v.reads[2].answer(doc({ report: { rev: 7, srcRev: 4 }, layoutRev: 7, layoutSrcRev: 4 }));
  await settle();
  assert.equal(v.appliedSrcRev, 4);
  assert.equal(vm.runInContext('docResync.reopen', v), null);
});

test('an unversioned completion after reconnect checks the resident source only once', async t => {
  const { v, sheet } = openingViewer(t, true);
  await settle();
  v.stream.onopen();
  v.reads[1].answer(doc({ handoff: { stream: sheet.stream, through: 0 } }));
  await settle();
  v.send({ kind: 'opening-settled' });
  await settle();
  assert.equal(v.reads.length, 3);
  v.reads[2].answer(doc({ report: { rev: 6, srcRev: 3 }, layoutRev: 6, layoutSrcRev: 3 }));
  await settle();
  v.send({ kind: 'opening-settled' });
  assert.equal(v.reads.length, 3);
  assert.equal(v.appliedSrcRev, 3);
});

test('a guarded resident read can finish a mirrored opening with every end notice lost', async t => {
  const v = viewer(t);
  v.send({ kind: 'reset-pending', documentEpoch: 3 });
  v.documentReset.acknowledge(3);
  v.send({ kind: 'reopen', documentEpoch: 3, sheet: { epoch: 3, rev: 2, seq: 0, stream: 'next' } });
  v.reads.at(-1).answer(doc({ documentEpoch: 3, guarded: true }));
  await settle();
  assert.equal(v.reads.length, 2);
  assert.equal(v.documentReset.pending, null);
  assert.deepEqual(v.reports, [5]);
});

test('resident handoff retires hidden backgrounds even if those pages never render', t => {
  const v = viewer(t);
  let check, stopped = false;
  v.IntersectionObserver = class {
    constructor(fn) { check = fn; }
    observe() {}
    disconnect() { stopped = true; }
  };
  const viewport = {top:0, bottom:800, height:800};
  v.pagesEl.getBoundingClientRect = () => viewport;
  const removed = [];
  const papers = new Map();
  for (const n of [1,2]) {
    v.pageDivs.set(n, { classList:{ contains:()=>false, remove(){} }, append(){}, querySelector:()=>null,
      getBoundingClientRect:()=>({top:800*(n-1),bottom:800*n,height:800}) });
    papers.set(n, {isConnected:true,remove(){ removed.push(n); },setAttribute(){}});
  }
  v.backPendingPages(papers, true);
  check();
  assert.deepEqual(removed, [2]);
  viewport.top = 800;
  viewport.bottom = 1600;
  check();
  assert.deepEqual(removed, [2,1]);
  assert.ok(stopped);
});

test('a guarded resident can win the race with an opening sheet and still miss an edit', async t => {
  const v = viewer(t);
  v.send({ kind: 'reset-pending', documentEpoch: 3 });
  v.documentReset.acknowledge(3);
  v.send({ kind: 'reopen', documentEpoch: 3, sheet: { epoch: 3, rev: 2, seq: 0, stream: 'next' } });
  v.reads.at(-1).answer(doc({ documentEpoch: 3, guarded: true }));
  await settle();
  v.stream.onopen();
  await settle();
  const pending = v.reads.at(-1);
  v.send({ kind: 'opening-settled', documentEpoch: 3 });
  await settle();
  assert.equal(pending.signal.aborted, true);
  pending.answer(doc({ documentEpoch: 3 }));
  v.reads.at(-1).answer(doc({ documentEpoch: 3, report: { rev: 7, srcRev: 4 }, layoutRev: 7, layoutSrcRev: 4 }));
  await settle();
  assert.equal(v.appliedSrcRev, 4);
});

test('a guarded opening recovers the skipped source even when the next update has no changed pages', async t => {
  const v = viewer(t);
  v.reads[0].answer(doc({ guarded: true, pages: [replace(1, 'child body').displayList] }));
  await settle();
  v.send(update(6, 3, [replace(1, 'child revised')]));
  await settle();
  assert.equal(v.reads.length, 1);
  // Revision 4 carried an edit. A refresh of revision 5 has no page delta.
  v.send(update(8, 5, []));
  await settle();
  assert.equal(v.reads.length, 2);
  v.reads[1].answer(doc({ report: { rev: 8, srcRev: 5 }, layoutRev: 8, layoutSrcRev: 5,
    pages: [replace(1, 'child revised\nnext').displayList] }));
  await settle();
  assert.equal(v.provisionalDisplayLists.get(1).commands[0].text, 'child revised\nnext');
  v.send({ kind: 'opening-settled', srcRev: 5 });
  await settle();
  assert.equal(v.reads.length, 2);
});

test('a dropped report cannot split a moved paragraph from its source cover', t => {
  const v = viewer(t);
  const source = v.ensureShell(1);
  source.dataset.prov = '1';
  const svg = { openingRows: [{ text: 'sample' }], isConnected: true,
    setAttribute() {}, remove() { this.isConnected = false; } };
  const papers = new Map([[1, svg]]);
  papers.atomic = true;
  v.backPendingPages(papers, true);
  const cover = vm.runInContext('docResync.backing', v);
  const here = { dl: pageList(1) }, there = { dl: pageList(2) };
  const visible = new Set([1, 2]);
  assert.equal(cover.blocks([there], [here, there], visible), true);
  cover.unmask();
  assert.equal(cover.blocks([there], [there], visible), true);
  assert.equal(cover.blocks([here], [here, there], visible), true);
  assert.equal(cover.blocks([here, there], [here, there], visible), false);
  assert.equal(source.openingCover, svg);
  cover();
  assert.equal(source.openingCover, undefined);
  assert.equal(svg.isConnected, false);
});
