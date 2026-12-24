// Edit hot-path invariants (docs/10): bounded foreground, checkpoint-suffix
// preservation, deferred chain work, and the defining equation of the whole
// incremental design — "any edit sequence converges to exactly what a fresh
// engine computes from the final source". These fork real lualatex processes;
// skipped without a TeX installation.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { CanonicalRenderer } from '../engine/checkpoint/canonical.js';
import { buildDisplayList } from '../engine/checkpoint/display-list.js';
import { buildStream } from '../engine/checkpoint/stream.js';
import { handlePeerMessage } from '../engine/checkpoint/peer-message.js';
import { mayCaptureDisplayMath } from '../engine/checkpoint/render-hold.js';
import { preemptResidentRenders } from '../engine/checkpoint/render-pump.js';
import {
  buildLeasePreviewSettlement,
  claimReplaceablePreviewJob,
  withReplaceablePreviewJob,
} from '../engine/checkpoint/build-lease-preview.js';
import { abortBackgroundJob } from '../engine/checkpoint/abort-background-job.js';
import { scheduleBackground } from '../engine/checkpoint/background-scheduler.js';
import { classifyDocument } from '../engine/checkpoint/safety.js';
import { sourceClosure } from '../engine/checkpoint/closure.js';
import { classifyStructuralAliases } from '../engine/checkpoint/structural-aliases.js';
import { ShippingChain } from '../engine/checkpoint/shipping.js';
import { makeShippingChain, shippingInputState } from '../engine/checkpoint/shipping-manager.js';
import { renderIsolatedBlock } from '../engine/checkpoint/isolated-render.js';
import { isoCompile } from '../engine/checkpoint/iso-compile.js';
import { segmentBody, diffBlocks } from '../engine/segmenter.js';
import { preserveCheckpointSuffix } from '../engine/checkpoint/checkpoint-preservation.js';
import { runUpdateTypesetPhase } from '../engine/checkpoint/update-typeset-phase.js';
import { finalizeShippingExactUpdate } from '../engine/checkpoint/update-finalize.js';
import { classifyResidentEdit } from '../engine/checkpoint/resident-edit-admission.js';
import { plainPreviewWitness, canDeferPlainVerification } from '../engine/checkpoint/plain-preview.js';
import {
  buildTerminalCanonicalPatch,
  canonicalAnchorClientEditTimestamp,
  captureCanonicalAnchorBase,
  captureCanonicalAnchorLedger,
  ledgerAdmitsBlock,
  mergeCumulativeAnchorPatch,
  classifyChildInputMutation,
  flattenCompleteAnchorCandidateGroups,
  dirtyWithoutPatchFallback,
  planTerminalCanonicalAnchor,
  isOwnAutosavePlainInput,
  removedOverlayPlainTextDelta,
  singlePlainTextDelta,
  warmCanonicalProofOutcome,
} from '../engine/checkpoint/canonical-anchor.js';
import { singleLiteralChildReadProof } from '../engine/checkpoint/dependency-read-proof.js';
import { distinctCheckpointPeerCount } from '../engine/checkpoint/checkpoint-retirement.js';
import {
  buildPdfPaintPage,
  certifyCanonicalBlock,
  galleyMixedLineWitnesses,
  mixedGalleyFrame,
  mixedGalleyFrameDifference,
} from '../engine/checkpoint/canonical-paint-index.js';

const TEST_WORK_ROOT = process.env.TDOM_TEST_WORK_ROOT;
const workDir = (name) => TEST_WORK_ROOT
  ? path.join(TEST_WORK_ROOT, name)
  : fileURLToPath(new URL(`../${name}`, import.meta.url));
const WORK = workDir('.tdom-hotpath-test');
const WORK2 = workDir('.tdom-hotpath-test-scratch');
const WORK3 = workDir('.tdom-hotpath-test-mixed-shipping');

const available = await promisify(execFile)('lualatex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);
const opts = available ? {} : { skip: 'lualatex not installed' };

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function multiLocusFixture(indices = [2, 9, 16]) {
  const oldBlocks = Array.from({ length: 20 }, (_, index) => ({
    id: `b${index}`, text: `Paragraph ${index} with $x+1$ inline.`, hash: `h${index}`,
    start: index * 100, end: index * 100 + 99,
    galley: { closure: 'native', items: [], labels: [] },
    galleyHash: `g${index}`, stateVec: '[0,0,0,0]', closure: { native: true },
  }));
  const segs = oldBlocks.map((block, index) => ({ ...block,
    text: block.text + (indices.includes(index) ? 'x' : ''),
    hash: block.hash + (indices.includes(index) ? 'x' : ''),
  }));
  const diff = diffBlocks(oldBlocks, segs, () => { throw new Error('unexpected new block'); });
  const checkpoints = new Map(oldBlocks.map((_, index) => [index, { send() {} }]));
  const preserved = preserveCheckpointSuffix({ checkpoints, renderHold: new Map(), editHold: indices,
    bounds: diff.bounds });
  const engine = { blocks: diff.blocks, ...preserved, pages: [], previewPolicy: 'structured',
    coldDirty: new Set(), pendingChain: null, warmFocus: { id: 'b9' },
    chunks: new Map(), maxCheckpoints: 8, labelTable: new Map(), hrefTable: new Map(),
    labelCount: new Map(), vanishedLabels: new Set(), refIndex: new Map(), tocHash: 'toc',
    foregroundRenderIds: new Set(diff.dirty), diagnostics: [] };
  const visited = [];
  const callbacks = {
    nearestCheckpoint: (index) => Math.max(...[...engine.checkpoints.keys()].filter(key => key <= index)),
    typesetBlock: async (index) => {
      visited.push(index);
      engine.checkpoints.set(index + 1, { send() {} });
      return { ...engine.blocks[index].galley, hash: `g${index}${indices.includes(index) ? 'x' : ''}`,
        stateVec: '[0,0,0,0]' };
    },
    adoptGalley: (block, galley) => {
      block.galley = galley;
      block.galleyHash = galley.hash;
      block.stateVec = galley.stateVec;
      engine.coldDirty.delete(block.id);
    },
    queueChainWork: () => { throw new Error('unexpected propagation'); },
    retypesetChain: () => { throw new Error('unexpected dependency'); },
    paginateNow: () => [], computeToc: () => ({ hash: 'toc' }), queueMovedOffsets() {},
  };
  const options = { oldBlocks, diff, dirtySource: diff.dirty, firstDirty: indices[0],
    timer: { lap() {} }, defRe: /\\def\b/, callbacks };
  return { engine, options, visited };
}

test('multi-locus: every changed region retains its input checkpoint', () => {
  const { engine } = multiLocusFixture();
  for (const index of [2, 9, 16]) {
    assert.ok(engine.checkpoints.has(index), `input ${index} survived`);
    assert.equal(!!engine.checkpoints.get(index).vstale, index !== 2);
  }
});

test('multi-locus: fresh exact neighbors do not force replay between converged regions', async () => {
  const { engine, options, visited } = multiLocusFixture();
  for (const index of [5, 12]) {
    Object.assign(engine.blocks[index], { needsRender: true, fidelity: { blockExact: true } });
    engine.foregroundRenderIds.add(`b${index}`);
    engine.chunks.set(`b${index}`, { forGalley: `g${index}` });
  }
  await runUpdateTypesetPhase(engine, options);
  assert.deepEqual(visited, [2, 3, 9, 10, 16, 17]);
  assert.equal(engine._typesetResult.verdict, 'clean');
});

test('multi-locus: a missing exact neighbor whose input is resident is held for its render, not replayed', async () => {
  for (const held of [false, true]) {
    const { engine, options, visited } = multiLocusFixture();
    Object.assign(engine.blocks[5], { needsRender: true, fidelity: { blockExact: true } });
    engine.foregroundRenderIds.add('b5');
    if (held) engine.editHold.push(5);
    await runUpdateTypesetPhase(engine, options);
    assert.equal(visited.includes(5), false);
    // an input nothing pinned yet is pinned now, so it outlives the walk
    assert.equal(engine.renderHold.has(5), !held);
  }
  // without the checkpoint in front of it the block is replayed, as before
  const { engine, options, visited } = multiLocusFixture();
  Object.assign(engine.blocks[5], { needsRender: true, fidelity: { blockExact: true } });
  engine.foregroundRenderIds.add('b5');
  engine.checkpoints.delete(5);
  await runUpdateTypesetPhase(engine, options);
  assert.equal(visited.includes(5), true);
});

test('missing pixels before the edit send the walk back on the edited page only', async () => {
  const drawing = (...ids) => ({ draw: ids.map((id) => ({ u: { blockId: id } })) });
  for (const [pages, back] of [
    [[drawing('b3', 'b4', 'b5'), drawing('b5', 'b9')], true], // b5 runs onto the edited page
    [[drawing('b4', 'b5', 'b6'), drawing('b6', 'b9')], false], // b5 is on the page b6 ties to it
  ]) {
    const { engine, options, visited } = multiLocusFixture([9]);
    engine.pages = pages;
    Object.assign(engine.blocks[5], { needsRender: true, fidelity: { blockExact: true } });
    engine.foregroundRenderIds.add('b5');
    engine.checkpoints.delete(5);
    await runUpdateTypesetPhase(engine, options);
    assert.equal(visited[0], back ? 4 : 9);
    assert.equal(engine._typesetResult.verdict, 'clean');
  }
});

test('multi-locus: a real state ripple must cross clean blocks before skipping', async () => {
  const { engine, options, visited } = multiLocusFixture();
  const typeset = options.callbacks.typesetBlock;
  options.callbacks.typesetBlock = async (index) => ({ ...await typeset(index),
    stateVec: index >= 2 && index < 8 ? '[1,0,0,0]' : '[0,0,0,0]' });
  await runUpdateTypesetPhase(engine, options);
  assert.deepEqual(visited, [2, 3, 4, 5, 6, 7, 8, 9, 10, 16, 17]);
});

// 20 blocks of which `removed` are gone and `edited` changed, the walk's
// callbacks as in multiLocusFixture, and only `held` old boundaries resident
function removalFixture({ removed, edited = [], held = null, watch = [] }) {
  const oldBlocks = Array.from({ length: 20 }, (_, index) => ({
    id: `b${index}`, text: `Paragraph ${index}.`, hash: `h${index}`,
    start: index * 100, end: index * 100 + 99,
    galley: { closure: 'native', items: [], labels: [] },
    galleyHash: `g${index}`, stateVec: '[0,0,0,0]', closure: { native: true },
  }));
  const segs = oldBlocks.filter((_, index) => !removed.includes(index)).map((block) => {
    const index = Number(block.id.slice(1));
    return edited.includes(index) ? { ...block, text: block.text + 'x', hash: block.hash + 'x' } : block;
  });
  const diff = diffBlocks(oldBlocks, segs, () => { throw new Error('unexpected new block'); });
  const checkpoints = new Map((held ?? oldBlocks.map((_, index) => index)).map((index) => [index, { was: index, send() {} }]));
  const preserved = preserveCheckpointSuffix({ checkpoints, renderHold: new Map(), editHold: [], bounds: diff.bounds });
  const engine = { blocks: diff.blocks, ...preserved, pages: [], previewPolicy: 'structured',
    coldDirty: new Set(), pendingChain: null, chunks: new Map(), maxCheckpoints: 8,
    labelTable: new Map(), hrefTable: new Map(), labelCount: new Map(), vanishedLabels: new Set(),
    refIndex: new Map(), tocHash: 'toc', foregroundRenderIds: new Set(diff.dirty), diagnostics: [],
    defsReported: watch.length > 0 };
  const visited = [];
  const queued = [];
  const galleyOf = (block) => ({ ...block.galley, hash: block.galleyHash, stateVec: block.stateVec });
  const callbacks = {
    nearestCheckpoint: (index) => Math.max(...[...engine.checkpoints.keys()].filter(key => key <= index)),
    typesetBlock: async (index) => {
      visited.push(engine.blocks[index].id);
      engine.checkpoints.set(index + 1, { send() {} });
      const block = engine.blocks[index];
      return diff.dirty.has(block.id) ? { ...galleyOf(block), hash: block.galleyHash + 'x' } : galleyOf(block);
    },
    adoptGalley: (block, galley) => {
      block.galley = galley;
      block.galleyHash = galley.hash;
      block.stateVec = galley.stateVec;
      block.defSig = galley.defs ?? null;
      engine.coldDirty.delete(block.id);
    },
    queueChainWork: (kind, from) => queued.push([kind, from]),
    retypesetChain: () => { throw new Error('unexpected dependency'); },
    paginateNow: () => [], computeToc: () => ({ hash: 'toc' }), queueMovedOffsets() {},
  };
  let firstDirty = 0;
  while (firstDirty < segs.length && oldBlocks[firstDirty].hash === segs[firstDirty].hash) firstDirty++;
  const options = { oldBlocks, diff, dirtySource: diff.dirty, firstDirty,
    timer: { lap() {} }, defRe: /\\def\b/, callbacks };
  return { engine, options, visited, queued, diff };
}

test('the block after removed ones is typeset again from the boundary before them', async () => {
  // every boundary resident: the block that followed the removed one, alone
  let run = removalFixture({ removed: [9] });
  assert.deepEqual(run.diff.bounds.removedAt, [9]);
  assert.equal(run.engine.checkpoints.get(9).was, 9);
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b10']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
  // only two boundaries resident (as after an idle retirement): the replay from
  // the first does not pass over that block to the boundary kept after it
  run = removalFixture({ removed: [9], held: [0, 15] });
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b10']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
  // the last blocks removed: nothing follows them
  run = removalFixture({ removed: [18, 19] });
  assert.deepEqual(run.diff.bounds.removedAt, [18]);
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, []);
});

test('a removal after another change: the walk goes on to the block that follows it', async () => {
  const run = removalFixture({ removed: [9], edited: [2] });
  assert.deepEqual(run.diff.bounds.removedAt, [9]);
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b2', 'b3', 'b10']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
});

test('a block after which a watched name holds something else leaves the blocks after it to a rebuild', async () => {
  // the edited block reproduces its galley and exit state, the digest of the
  // watched names moved (def-watch.js)
  const sameGalley = (run, defsOf) => {
    for (const block of run.engine.blocks) block.defSig = 'w:before';
    run.options.callbacks.typesetBlock = async (index) => {
      const block = run.engine.blocks[index];
      run.visited.push(block.id);
      run.engine.checkpoints.set(index + 1, { send() {} });
      return { ...block.galley, hash: block.galleyHash, stateVec: block.stateVec, defs: defsOf(block.id) };
    };
  };
  const watch = ['attachment'];
  let run = removalFixture({ removed: [], edited: [5], watch });
  sameGalley(run, (id) => (id === 'b5' ? 'w:after' : 'w:before'));
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b5', 'b6']);
  assert.equal(run.engine._typesetResult.verdict, 'leak');
  assert.deepEqual(run.queued, [['rebuild', 7]]);
  assert.deepEqual([...run.engine.checkpoints.keys()].filter((index) => index > 7), [], 'the boundaries after the stop are gone');
  // the same digest: the walk stops on the edited block, as before
  run = removalFixture({ removed: [], edited: [5], watch });
  sameGalley(run, () => 'w:before');
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b5']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
  assert.deepEqual(run.queued, []);
  // a digest of another list of names proves nothing
  run = removalFixture({ removed: [], edited: [5], watch });
  sameGalley(run, (id) => (id === 'b5' ? 'v:after' : 'w:before'));
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
  // no digest for the edited block while names are watched: not known to be the same
  run = removalFixture({ removed: [], edited: [5], watch });
  sameGalley(run, (id) => (id === 'b5' ? undefined : 'w:before'));
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.equal(run.engine._typesetResult.verdict, 'leak');
  // nothing watched: a block reports no digest and the walk stops as before
  run = removalFixture({ removed: [], edited: [5] });
  run.options.callbacks.typesetBlock = async (index) => {
    const block = run.engine.blocks[index];
    run.visited.push(block.id);
    return { ...block.galley, hash: block.galleyHash, stateVec: block.stateVec };
  };
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b5']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
  // the block after removed ones, read in the state before them
  run = removalFixture({ removed: [9], watch });
  sameGalley(run, (id) => (id === 'b10' ? 'w:after' : 'w:before'));
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b10']);
  assert.equal(run.engine._typesetResult.verdict, 'leak');
  assert.deepEqual(run.queued, [['rebuild', 10]]);
  // ... and that block has no digest to compare (it never had one): the
  // blocks after it are not known to have been typeset in this state
  run = removalFixture({ removed: [9], watch });
  sameGalley(run, (id) => (id === 'b10' ? undefined : 'w:before'));
  run.engine.blocks[9].defSig = null;
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b10']);
  assert.equal(run.engine._typesetResult.verdict, 'leak');
  // the same digest before and after: the removed block left nothing
  run = removalFixture({ removed: [9], watch });
  sameGalley(run, () => 'w:before');
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b10']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
});

test('a block edited and the ones after it removed: the block that follows them is typeset again', async () => {
  // (one changed region that lost more blocks than it got. The edited block
  // reproduces its galley and exit state; the removed ones stood between it
  // and the block that follows)
  const run = removalFixture({ removed: [9, 10], edited: [8] });
  assert.deepEqual(run.diff.bounds.removals, [{ at: 9, oldFrom: 9, oldTo: 11, pure: false }]);
  run.options.callbacks.typesetBlock = async (index) => {
    const block = run.engine.blocks[index];
    run.visited.push(block.id);
    run.engine.checkpoints.set(index + 1, { send() {} });
    return { ...block.galley, hash: block.galleyHash, stateVec: block.stateVec };
  };
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, ['b8', 'b11']);
  assert.equal(run.engine._typesetResult.verdict, 'clean');
});

test('a walk that stops for a waiting keystroke leaves the block after removed ones to its resume', async () => {
  const run = removalFixture({ removed: [9], held: [0, 15] });
  run.options.coldBudgetMs = 1000;
  run.engine.keystrokePending = 1;
  await runUpdateTypesetPhase(run.engine, run.options);
  assert.deepEqual(run.visited, []);
  assert.equal(run.engine._typesetResult.verdict, 'cold');
  assert.deepEqual([...run.engine.coldDirty], ['b10']);
  assert.deepEqual(run.queued, [['cold', 0]]);
});

test('multi-locus native edits drain to a fresh engine after an intervening keystroke', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-multi-locus-'));
  const paragraphs = Array.from({ length: 24 }, (_, index) =>
    `Locus${index} ordinary prose with $x+1$ inline. ` + 'A sentence to fill the line. '.repeat(8) +
    (index === 7 || index === 15 ? '\n\n\\newpage' : ''));
  const source = ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}'].join('\n\n');
  const engine = new CheckpointEngine({ workDir: path.join(root, 'edited') });
  let finalSource, signature;
  try {
    await engine.open(source);
    await drain(engine);
    await engine.warmEditOffset(source.indexOf('Locus18'));
    const ids = [2, 10, 18].map(index => engine.blocks.find(block => block.text.includes(`Locus${index} `)).id);
    const oldHashes = ids.map(id => engine.blocks.find(block => block.id === id).galleyHash);
    const edited = source.replace('Locus2 ', 'Locus2X ').replace('Locus10 ', 'Locus10X ').replace('Locus18 ', 'Locus18X ');
    const report = await engine.edit(0, source.length, edited);
    assert.equal(report.stats.multiLocus, undefined);
    for (let index = 0; index < ids.length; index++) {
      assert.notEqual(engine.blocks.find(block => block.id === ids[index]).galleyHash, oldHashes[index]);
    }
    const at = engine.getSource().indexOf('Locus18X') + 'Locus18X'.length;
    const next = await engine.edit(at, at, 'Y');
    await drain(engine);
    assert.equal(engine.srcRev, next.srcRev, 'deferred work creates no source generation');
    assert.equal(engine.coldDirty.size, 0);
    finalSource = engine.getSource();
    signature = engine.blocks.map(block => [block.galleyHash, block.stateVec]);
  } finally {
    await engine.close();
    if (finalSource === undefined) rmSync(root, { recursive: true, force: true });
  }
  // One resident engine at a time on the shared 16GB development machine.
  const fresh = new CheckpointEngine({ workDir: path.join(root, 'fresh') });
  try {
    await fresh.open(finalSource);
    await drain(fresh);
    assert.deepEqual(signature, fresh.blocks.map(block => [block.galleyHash, block.stateVec]));
  } finally {
    await fresh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('propagation deadline survives repeated edits and resumes without another idle gate', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const work = { kind: 'settle', from: 2, phase: 'blocks', labels: new Set(), queuedAt: Date.now() };
  const engine = { pendingChain: work, bgAbort: false, editPending: 0, lastEditAt: Date.now(),
    blocks: [], renderHold: new Map(), renderWant: new Set(), diagnostics: [] };
  const starts = [];
  const callbacks = {
    locked: (fn) => fn(),
    runChainPass: () => { starts.push(Date.now()); engine.bgAbort = true; },
    enforceCheckpointCap() {},
  };
  // Every keystroke aborts and replaces the scheduler, as #update does.
  for (let edit = 0; edit < 17; edit++) {
    engine.bgAbort = false;
    engine.lastEditAt = Date.now();
    scheduleBackground(engine, [], callbacks);
    assert.equal(starts.length, 0, 'the quiet gate still applies before the bound');
    engine.bgAbort = true;
    t.mock.timers.tick(120);
    await engine.bgTask;
  }
  engine.bgAbort = false;
  engine.lastEditAt = Date.now();
  scheduleBackground(engine, [], callbacks);
  assert.deepEqual(starts, [102_040], 'overdue work runs while keystrokes are still arriving');
  await engine.bgTask;
  engine.bgAbort = false;
  scheduleBackground(engine, [], callbacks);
  await engine.bgTask;
  assert.equal(starts.length, 2, 'preemption does not restart the stale clock');
  assert.deepEqual(engine.diagnostics, []);
});

test('propagation deadline keeps edit priority and leaves grid work idle-gated', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const engine = { pendingChain: { kind: 'rebuild', queuedAt: 90_000 }, bgAbort: false,
    editPending: 1, lastEditAt: Date.now(), blocks: [], renderHold: new Map(), renderWant: new Set(), diagnostics: [] };
  let runs = 0;
  const callbacks = { locked: (fn) => fn(), runChainPass: () => { runs++; }, enforceCheckpointCap() {} };
  scheduleBackground(engine, [], callbacks);
  await engine.bgTask;
  assert.equal(runs, 0, 'an overdue pass cannot run ahead of a waiting keystroke');
  engine.editPending = 0;
  let grantLock;
  callbacks.locked = (fn) => new Promise((resolve) => { grantLock = () => resolve(fn()); });
  scheduleBackground(engine, [], callbacks);
  engine.editPending = 1;
  grantLock();
  await engine.bgTask;
  assert.equal(runs, 0, 'an edit arriving while the pass waits for the lock also wins');
  engine.editPending = 0;
  callbacks.locked = (fn) => fn();
  engine.pendingChain = { kind: 'grid', queuedAt: 90_000 };
  callbacks.runChainPass = () => { runs++; engine.pendingChain = null; };
  scheduleBackground(engine, [], callbacks);
  t.mock.timers.tick(299);
  await Promise.resolve();
  assert.equal(runs, 0, 'grid materialization gets no propagation deadline');
  t.mock.timers.tick(25);
  await engine.bgTask;
  assert.equal(runs, 1, 'the ordinary idle gate still opens');
});

test('Build lease settles active preview jobs and gates queued replacements', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-preview-build-lease-'));
  const canonical = new CanonicalRenderer({ workDir: root });
  const engine = { closed: false, canonical, buildLeasePreviewJobs: new Set() };
  let finishActive;
  try {
    const active = withReplaceablePreviewJob(engine, 'isolated-render', () =>
      new Promise((resolve) => { finishActive = resolve; }));
    await nextTurn();
    assert.equal(engine.buildLeasePreviewJobs.size, 1);

    const acquired = canonical.acquireBuildLease('build:preview', 10_000);
    const settling = buildLeasePreviewSettlement(acquired, engine.buildLeasePreviewJobs);
    assert.equal(settling.reason, 'preview-work-settling');
    assert.equal(settling.requestId, 'build:preview');
    assert.equal(settling.token, acquired.token);
    assert.equal(settling.activePreviewJobs, 1);
    assert.deepEqual(settling.activePreviewWork.map((job) => job.kind), ['isolated-render']);
    assert.equal(settling.activePreviewWork[0].activeMs >= 0, true);

    const retried = canonical.acquireBuildLease('build:preview', 10_000);
    assert.equal(retried.idempotent, true);
    assert.equal(buildLeasePreviewSettlement(retried, engine.buildLeasePreviewJobs)?.reason,
      'preview-work-settling');

    const queue = new Map([['block', true]]);
    let queuedStarted = false;
    const queued = withReplaceablePreviewJob(engine, 'resident-render', async () => {
      queuedStarted = true;
      queue.delete('block');
    });
    await nextTurn();
    assert.equal(queuedStarted, false);
    assert.equal(queue.has('block'), true, 'the latest-wins entry remains while the lease is active');

    finishActive();
    await active;
    assert.equal(engine.buildLeasePreviewJobs.size, 0);
    assert.equal(buildLeasePreviewSettlement(
      canonical.acquireBuildLease('build:preview', 10_000),
      engine.buildLeasePreviewJobs
    ), null, 'the same request receives its token as soon as finite work settles');

    canonical.releaseBuildLease('build:preview', acquired.token);
    await queued;
    assert.equal(queuedStarted, true);
    assert.equal(queue.has('block'), false);

    await assert.rejects(
      withReplaceablePreviewJob(engine, 'header-render', async () => {
        throw new Error('injected preview failure');
      }),
      /injected preview failure/
    );
    assert.equal(engine.buildLeasePreviewJobs.size, 0, 'failed jobs release their active claim');
    const claim = await claimReplaceablePreviewJob(engine, 'async-rescue');
    assert.equal(claim.finish(), true);
    assert.equal(claim.finish(), false, 'finishing a claim twice is harmless');
  } finally {
    canonical.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Build lease release, expiry, and close wake preview gate waiters', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-preview-build-wake-'));
  const canonical = new CanonicalRenderer({ workDir: root });
  const engine = { closed: false, canonical, buildLeasePreviewJobs: new Set() };
  try {
    const releasedLease = canonical.acquireBuildLease('build:release', 10_000);
    let releasedStarted = false;
    const afterRelease = withReplaceablePreviewJob(engine, 'resident-render', async () => {
      releasedStarted = true;
    });
    await nextTurn();
    assert.equal(releasedStarted, false);
    canonical.releaseBuildLease('build:release', releasedLease.token);
    await afterRelease;
    assert.equal(releasedStarted, true);

    canonical.acquireBuildLease('build:expiry', 1_000);
    let expiryStarted = false;
    let expiryDeadline;
    try {
      await Promise.race([
        withReplaceablePreviewJob(engine, 'isolated-render', async () => {
          expiryStarted = true;
        }),
        new Promise((_, reject) => {
          expiryDeadline = setTimeout(() => reject(new Error('lease expiry did not wake')), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(expiryDeadline);
    }
    assert.equal(expiryStarted, true);

    canonical.acquireBuildLease('build:close', 10_000);
    let closeStarted = false;
    const afterClose = withReplaceablePreviewJob(engine, 'header-render', async () => {
      closeStarted = true;
    });
    await nextTurn();
    engine.closed = true;
    canonical.dispose();
    assert.equal(await afterClose, undefined);
    assert.equal(closeStarted, false);
    assert.equal(engine.buildLeasePreviewJobs.size, 0);
  } finally {
    canonical.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('shipping checkpoints stay bounded across long documents and resident budget changes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-shipping-cap-'));
  let budget = 8;
  const chain = new ShippingChain({ workDir: root, checkpointBudget: () => budget });
  const retired = [];
  const peer = page => ({ alive: true, pid: 0, send: message => {
    assert.equal(message, 'DIE\n');
    retired.push(page);
  } });
  try {
    for (let page = 0; page <= 316; page++) {
      chain.checkpoints.set(page, peer(page));
      chain.trimCheckpoints();
      assert.ok(chain.checkpoints.size <= 8);
      assert.ok(chain.checkpoints.has(0), 'the root remains a replay frontier');
      assert.ok(chain.checkpoints.has(page), 'recent page stays warm');
    }
    assert.ok(retired.length >= 309);
    assert.ok([...chain.checkpoints.keys()].some(page => page > 0 && page < 160), 'sparse earlier coverage survives');
    budget = 2;
    chain.trimCheckpoints();
    assert.deepEqual([...chain.checkpoints.keys()], [0, 316]);
    budget = 1;
    chain.trimCheckpoints();
    assert.deepEqual([...chain.checkpoints.keys()], [0]);
    assert.equal(chain.info().checkpointLimit, 1);
    assert.equal(chain.info().checkpointCount, 1);
  } finally {
    await chain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('shipping treats one known literal child edit as a real immutable replay unit', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-shipping-child-input-'));
  const docDir = path.join(root, 'project');
  const overlayDir = path.join(root, 'overlay');
  const workDir = path.join(root, 'ship');
  const child = path.join(docDir, 'content', 'child.tex');
  const overlayChild = path.join(overlayDir, 'content', 'child.tex');
  mkdirSync(path.dirname(child), { recursive: true });
  mkdirSync(path.dirname(overlayChild), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(child, 'disk fallback\n');
  const source = String.raw`\documentclass{article}
\begin{document}
prefix\newpage

\input{content/child.tex}

tail
\end{document}
`;
  const unitsOf = (text) => {
    const begin = text.indexOf('\\begin{document}') + '\\begin{document}'.length;
    const end = text.indexOf('\\end{document}', begin);
    const body = text.slice(begin, end);
    const segments = segmentBody(body, 0);
    const units = segments.map((segment, index) =>
      body.slice(index === 0 ? 0 : segment.start, segments[index + 1]?.start ?? body.length));
    units.push('\\end{document}');
    return units;
  };
  const targetUnit = unitsOf(source).findIndex((unit) => unit.includes('\\input{content/child.tex}')) + 1;
  assert.ok(targetUnit > 1);
  let revision = 1;
  let currentChild = '観測値はAです。\n';
  const engine = {
    workDir,
    docDir,
    overlayDir,
    file: 'main.tex',
    preHash: 'pre',
    srcRev: revision,
    shipSessionId: 'child-session',
    shipDocumentEpoch: 1,
    shipDesiredCanonicalId: 1,
    shipDesiredCanonicalHash: 'canon',
    includes: new Map(),
    shippingIncludeTrace: [],
    store: { get: () => source },
  };
  const state = (value, changes = null, { command = 'input', sourceText = source } = {}) => {
    currentChild = value;
    writeFileSync(overlayChild, value);
    engine.srcRev = revision++;
    engine.store = { get: () => sourceText };
    engine.includes.set(child, { mtime: engine.srcRev, readPath: overlayChild, text: value });
    const rootUnit = unitsOf(sourceText).findIndex((unit) =>
      unit.includes(`\\${command}{content/child.tex}`)) + 1;
    engine.shippingIncludeTrace = [{
      actualPath: child,
      readPath: overlayChild,
      command,
      raw: 'content/child.tex',
      depth: 0,
      parentFile: path.join(docDir, 'main.tex'),
      rootUnit,
    }];
    return shippingInputState(engine, changes);
  };
  const unreachable = path.join(docDir, 'content', 'no-longer-read.tex');
  writeFileSync(unreachable, 'current disk bytes\n');
  engine.includes.set(unreachable, {
    mtime: 1,
    readPath: unreachable,
    text: 'stale cached bytes\n',
  });
  const stateA = state(currentChild);
  assert.equal(stateA.dependencies.some((entry) => entry.actualPath === unreachable), false,
    'a no-longer-reached include cache entry is outside the input snapshot');
  assert.equal(stateA.mirrorEntries.some((entry) => entry.projectPath === 'content/no-longer-read.tex'), false,
    'stale cached bytes cannot shadow the current disk fallback');
  const chain = new ShippingChain({ workDir, docDir, overlayDir });
  const sent = new Map();
  const peer = (page) => ({ alive: true, pid: 0, gen: 0, send: (message) => {
    if (!sent.has(page)) sent.set(page, []);
    sent.get(page).push(message);
  } });
  chain.source = source;
  chain.lines = unitsOf(source);
  chain.inputState = stateA;
  chain.acceptedSnapshotId = stateA.identity.snapshotId;
  chain.baselinePages = 8;
  chain.baselineManifest = {};
  chain.checkpoints.set(0, peer(0));
  chain.checkpoints.set(4, peer(4));
  chain.checkpoints.set(5, peer(5));
  chain.ships = [
    { page: 4, nline: targetUnit - 1, gen: 0 },
    { page: 5, nline: targetUnit, gen: 0 },
  ];
  try {
    const stateB = state('観測値はBです。\n', { changed: [child], removed: [] });
    const b = chain.resume(source, stateB);
    assert.deepEqual(b, { mode: 'resumed', fromPage: 5, firstChanged: targetUnit });
    assert.deepEqual(sent.get(5), ['DIE\n'], 'checkpoint inside the old child input is retired');
    assert.match(readFileSync(path.join(chain.inputMirrorDir, 'content', 'child.tex'), 'utf8'), /B/);
    assert.equal(chain.acceptedSnapshotId, stateB.identity.snapshotId);

    const bGeneration = chain.gen;
    const stateC = state('観測値はCです。\n', { changed: [child], removed: [] });
    const c = chain.resume(source, stateC);
    assert.equal(c.mode, 'resumed');
    assert.ok(chain.gen > bGeneration, 'a rapid child edit supersedes the B lineage');
    assert.match(readFileSync(path.join(chain.inputMirrorDir, 'content', 'child.tex'), 'utf8'), /C/);
    assert.equal(chain.acceptedSnapshotId, stateC.identity.snapshotId);

    const acceptedGeneration = chain.gen;
    const acceptedSnapshot = chain.acceptedSnapshotId;
    const unknown = state('観測値はCです。\n', { changed: [], removed: [], unknown: true });
    assert.deepEqual(chain.resume(source, unknown), {
      mode: 'reboot-needed', reason: 'dependency-change-unobserved',
    });
    assert.equal(chain.gen, acceptedGeneration);
    assert.equal(chain.acceptedSnapshotId, acceptedSnapshot, 'unknown refresh cannot retag old pixels');

    const mixedSource = source.replace('tail', 'tail changed');
    const mixed = state('観測値はCです。\n', { changed: [], removed: [], unknown: true }, {
      sourceText: mixedSource,
    });
    assert.deepEqual(chain.resume(mixedSource, mixed), {
      mode: 'reboot-needed', reason: 'mixed-source-dependency-edit',
    });

    const dynamicSource = source.replace('prefix\\newpage', String.raw`\def\p{content/}
\input{\p child.tex}
prefix\newpage`);
    const dynamicOld = state('観測値はCです。\n', null, { sourceText: dynamicSource });
    const dynamicNew = state('観測値はDです。\n', { changed: [child], removed: [] }, {
      sourceText: dynamicSource,
    });
    chain.source = dynamicSource;
    chain.lines = unitsOf(dynamicSource);
    chain.inputState = dynamicOld;
    chain.acceptedSnapshotId = dynamicOld.identity.snapshotId;
    chain.ships = [{ page: 4, nline: dynamicNew.dependencies[0].reads[0].rootUnit - 1, gen: chain.gen }];
    chain.checkpoints.set(4, peer(4));
    assert.deepEqual(chain.resume(dynamicSource, dynamicNew), {
      mode: 'reboot-needed', reason: 'dependency-reboot-required',
    }, 'an unresolved earlier reader prevents child-local replay');

    const unsafeRoot = source.replace('prefix\\newpage', String.raw`\directlua{texio.write('stateful')}
prefix\newpage`);
    const unsafeOld = state('観測値はCです。\n', null, { sourceText: unsafeRoot });
    const unsafeNew = state('観測値はDです。\n', { changed: [child], removed: [] }, {
      sourceText: unsafeRoot,
    });
    chain.source = unsafeRoot;
    chain.lines = unitsOf(unsafeRoot);
    chain.inputState = unsafeOld;
    chain.acceptedSnapshotId = unsafeOld.identity.snapshotId;
    assert.deepEqual(chain.resume(unsafeRoot, unsafeNew), {
      mode: 'reboot-needed', reason: 'dependency-reboot-required',
    }, 'child replay keeps the root document-effect safety profile');

    const includeSource = source.replace('\\input{content/child.tex}', '\\include{content/child.tex}');
    const includeOld = state('観測値はCです。\n', null, { command: 'include', sourceText: includeSource });
    const includeNew = state('観測値はDです。\n', { changed: [child], removed: [] }, {
      command: 'include', sourceText: includeSource,
    });
    chain.source = includeSource;
    chain.lines = unitsOf(includeSource);
    chain.inputState = includeOld;
    chain.acceptedSnapshotId = includeOld.identity.snapshotId;
    chain.ships = [{ page: 4, nline: includeNew.dependencies[0].reads[0].rootUnit - 1, gen: chain.gen }];
    chain.checkpoints.set(4, peer(4));
    assert.deepEqual(chain.resume(includeSource, includeNew), {
      mode: 'resumed', fromPage: 5, firstChanged: includeNew.dependencies[0].reads[0].rootUnit,
    }, 'a chapter read with \\include is replayed from the boundary before it, as one read with \\input is');

    // (the unit must be the \include of that file and nothing else)
    const sharedSource = includeSource.replace('\\include{content/child.tex}', '\\include{content/child.tex} tail of the unit');
    const sharedOld = state('観測値はDです。\n', null, { command: 'include', sourceText: sharedSource });
    const sharedNew = state('観測値はEです。\n', { changed: [child], removed: [] }, {
      command: 'include', sourceText: sharedSource,
    });
    chain.source = sharedSource;
    chain.lines = unitsOf(sharedSource);
    chain.inputState = sharedOld;
    chain.acceptedSnapshotId = sharedOld.identity.snapshotId;
    assert.deepEqual(chain.resume(sharedSource, sharedNew), {
      mode: 'reboot-needed', reason: 'dependency-reboot-required',
    }, 'an \\include that shares its unit with other text is not one replay unit');

    // A file the chapter reads (a section of it): the chapter's unit is the
    // replay unit, as it is for the chapter's own text.
    const chapter = path.join(docDir, 'content', 'chapter.tex');
    const nestedSource = source.replace('\\input{content/child.tex}', '\\include{content/chapter}');
    const nestedState = (value, changes = null, { command = 'input', twice = false } = {}) => {
      writeFileSync(overlayChild, value);
      engine.srcRev = revision++;
      engine.store = { get: () => nestedSource };
      const chapterText = `\\chapter{C}\n\n\\${command}{content/child.tex}\n${twice ? `\n\\${command}{content/child.tex}\n` : ''}`;
      writeFileSync(chapter, chapterText);
      engine.includes.set(chapter, { mtime: revision, readPath: chapter, text: chapterText });
      engine.includes.set(child, { mtime: engine.srcRev, readPath: overlayChild, text: value });
      const rootUnit = unitsOf(nestedSource).findIndex((unit) => unit.includes('\\include{content/chapter}')) + 1;
      const read = { actualPath: child, readPath: overlayChild, command, raw: 'content/child.tex', depth: 1, parentFile: chapter, rootUnit };
      engine.shippingIncludeTrace = [
        { actualPath: chapter, readPath: chapter, command: 'include', raw: 'content/chapter', depth: 0,
          parentFile: path.join(docDir, 'main.tex'), rootUnit },
        read, ...(twice ? [read] : []),
      ];
      return shippingInputState(engine, changes);
    };
    const nested = (options) => {
      const before = nestedState('観測値はEです。\n', null, options);
      const after = nestedState('観測値はFです。\n', { changed: [child], removed: [] }, options);
      const unit = after.dependencies.find((entry) => entry.actualPath === chapter).reads[0].rootUnit;
      chain.source = nestedSource;
      chain.lines = unitsOf(nestedSource);
      chain.inputState = before;
      chain.acceptedSnapshotId = before.identity.snapshotId;
      chain.ships = [{ page: 4, nline: unit - 1, gen: chain.gen }];
      chain.checkpoints.set(4, peer(4));
      return { answer: chain.resume(nestedSource, after), unit };
    };
    const section = nested();
    assert.deepEqual(section.answer, { mode: 'resumed', fromPage: 5, firstChanged: section.unit },
      'a file the chapter reads with \\input is replayed from the boundary before the chapter');
    assert.match(readFileSync(path.join(chain.inputMirrorDir, 'content', 'child.tex'), 'utf8'), /F/);
    assert.deepEqual(nested({ twice: true }).answer, { mode: 'reboot-needed', reason: 'dependency-reboot-required' },
      'a file the chapter reads twice has no single place in it');
    assert.deepEqual(nested({ command: 'subfile' }).answer, { mode: 'reboot-needed', reason: 'dependency-reboot-required' },
      'a file read with \\subfile is set in a group of its own, with its own input paths');

    // A chapter before the edited one reads a file from inside a line of
    // other text (the host's chapter window reads the other chapters' labels
    // so): TeX follows that reader alone, the trace does not hold it.
    const earlier = path.join(docDir, 'content', 'earlier.tex');
    const labels = path.join(docDir, '.held', 'labels.tex');
    mkdirSync(path.dirname(labels), { recursive: true });
    const embeddedSource = includeSource.replace('\\include{content/child.tex}',
      '\\include{content/earlier}\n\n\\include{content/child.tex}');
    const unitOf = (name) => unitsOf(embeddedSource).findIndex((unit) => unit.includes(`\\include{content/${name}}`)) + 1;
    const embeddedState = (value, changes, earlierText) => {
      writeFileSync(overlayChild, value);
      writeFileSync(earlier, earlierText);
      engine.srcRev = revision++;
      engine.store = { get: () => embeddedSource };
      engine.includes.set(earlier, { mtime: 1, readPath: earlier, text: earlierText });
      engine.includes.set(child, { mtime: engine.srcRev, readPath: overlayChild, text: value });
      const main = path.join(docDir, 'main.tex');
      engine.shippingIncludeTrace = [
        { actualPath: earlier, readPath: earlier, command: 'include', raw: 'content/earlier', depth: 0, parentFile: main, rootUnit: unitOf('earlier') },
        { actualPath: child, readPath: overlayChild, command: 'include', raw: 'content/child.tex', depth: 0, parentFile: main, rootUnit: unitOf('child.tex') },
      ];
      return shippingInputState(engine, changes);
    };
    const embedded = ({ name = labels, held = '\\makeatletter\n\\newlabel{a}{{1}{1}}\n', then = held } = {}) => {
      const earlierText = `\\begingroup\\input{${name}}\\endgroup\\clearpage\\setcounter{page}{5}\n`;
      writeFileSync(labels, held);
      const before = embeddedState('観測値はGです。\n', null, earlierText);
      writeFileSync(labels, then);
      const after = embeddedState('観測値はHです。\n', { changed: [child], removed: [] }, earlierText);
      chain.source = embeddedSource;
      chain.lines = unitsOf(embeddedSource);
      chain.inputState = before;
      chain.acceptedSnapshotId = before.identity.snapshotId;
      chain.ships = [{ page: 4, nline: unitOf('child.tex') - 1, gen: chain.gen }];
      chain.checkpoints.set(4, peer(4));
      return chain.resume(embeddedSource, after);
    };
    const refused = { mode: 'reboot-needed', reason: 'dependency-reboot-required' };
    assert.deepEqual(embedded(), { mode: 'resumed', fromPage: 5, firstChanged: unitOf('child.tex') },
      'a file an earlier chapter reads by absolute path from inside a line, one that reads nothing itself, leaves the chapter its replay');
    assert.deepEqual(embedded({ then: '\\makeatletter\n\\newlabel{a}{{2}{17}}\n\\newlabel{b}{{3}{21}}\n' }), refused,
      'the processes before the chapter hold that file as it was: other bytes are a reboot');
    assert.deepEqual(embedded({ held: '\\input{content/child.tex}\n' }), refused,
      'a file that reads another may have read the changed one');
    assert.deepEqual(embedded({ name: '.held/labels.tex' }), refused,
      'a name TeX looks up is not a file the text names');
    assert.deepEqual(embedded({ name: child }), refused,
      'the changed file itself, read where the disk has it');

    const delayed = [];
    const guardEngine = {
      ...engine,
      maxCheckpoints: 8,
      checkpoints: new Map(),
      shipStale: false,
      shipGenRev: new Map([[7, 2]]),
      shipGenSnapshot: new Map([[7, stateB.identity.snapshotId]]),
      shipDesiredInputSnapshot: stateC.identity.snapshotId,
      srcRev: 3,
      onShipWave: (wave) => delayed.push(wave),
    };
    const guardedChain = makeShippingChain(guardEngine, () => {});
    guardEngine.shipping = guardedChain;
    guardedChain.onWave({ gen: 7, snapshotId: stateB.identity.snapshotId });
    assert.deepEqual(delayed, [], 'an unsupported C revision blocks a delayed B wave');
    await guardedChain.close();
  } finally {
    await chain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('document switches bind replacement shipping to the new project and overlay', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-document-context-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const overlay = path.join(root, 'overlay');
  for (const dir of [first, second, overlay]) mkdirSync(dir);
  const previousShip = process.env.TDOM_SHIP;
  process.env.TDOM_SHIP = '1';
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: first });
  if (previousShip === undefined) delete process.env.TDOM_SHIP;
  else process.env.TDOM_SHIP = previousShip;
  try {
    const initial = engine.shipping;
    const checkpoints = engine.checkpoints;
    engine.checkpoints = new Map(Array.from({ length: engine.maxCheckpoints * 2 - 2 }, (_, i) => [i, {}]));
    assert.equal(initial.checkpointLimit(), 1,
      'the resident tree leaves one shipping checkpoint after reserving its feeder continuation');
    engine.checkpoints = checkpoints;
    await engine.setDocumentContext({ docDir: second, overlayDir: overlay });
    assert.notEqual(engine.shipping, initial);
    assert.equal(engine.shipping.docDir, second);
    assert.equal(engine.shipping.overlayDir, overlay);
    assert.equal(engine.canonical.docDir, second);
    assert.equal(engine.canonical.overlayDir, overlay);
    await engine.setDocumentContext({ docDir: first });
    assert.equal(engine.shipping.docDir, first);
    assert.equal(engine.shipping.overlayDir, null, 'previous unsaved inputs must not leak');
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('isolated exact chunks resolve project classes and prefer unsaved inputs', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-isolated-inputs-'));
  const docDir = path.join(root, 'project');
  const overlayDir = path.join(root, 'overlay');
  for (const dir of [docDir, overlayDir]) mkdirSync(dir);
  writeFileSync(path.join(docDir, 'tdomlocal.cls'), String.raw`\LoadClass{article}`);
  writeFileSync(path.join(docDir, 'content.tex'), String.raw`\errmessage{Stale disk input}`);
  writeFileSync(path.join(overlayDir, 'content.tex'), 'OverlayInputWitness');
  const block = { id: 'local', text: String.raw`\input{content.tex}`, galley: {}, galleyHash: 'local-inputs' };
  const engine = {
    workDir: path.join(root, 'work'), docDir, overlayDir,
    blocks: [block], counters: [], chunks: new Map(), isoChildren: new Set(),
    rescueQueue: new Map(), buildLeasePreviewJobs: new Set(),
    canonical: { buildLease: null, info: () => ({ inFlight: false }), waitForBuildLease: async () => {} },
    labelTable: new Map(), hrefTable: new Map(), geometry: {}, file: 'main.tex',
    store: { get: () => String.raw`\documentclass{tdomlocal}\begin{document}\input{content.tex}\end{document}` },
  };
  let repaginated = false;
  try {
    await renderIsolatedBlock(engine, {
      block, idx: 0,
      chunkTargets: () => [{ key: block.id, page: 1, w: 400, h: 30 }],
      asyncRepaginate: () => { repaginated = true; },
    });
    const chunk = engine.chunks.get(block.id);
    assert.ok(chunk?.editPdf, 'local class must produce an exact PDF');
    assert.equal(repaginated, true);
    const pdf = path.join(root, 'result.pdf');
    writeFileSync(pdf, chunk.editPdf);
    const result = await promisify(execFile)('pdftotext', [pdf, '-']);
    assert.match(result.stdout, /OverlayInputWitness/, 'unsaved input must shadow disk');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a malformed fork PDF retries cold without adopting partial chunks', opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-corrupt-fork-'));
  let finished;
  const peer = {
    send(command) {
      const jobdir = decodeURIComponent(command.trim().split(' ')[2]);
      writeFileSync(path.join(jobdir, 'driver.pdf'), '%PDF-1.7\ninvalid objects\n%%EOF\n');
      writeFileSync(path.join(jobdir, 'state.json'), JSON.stringify({ w: 100, h: 10, d: 0, items: [] }));
      finished();
    },
    sendRaw() {},
  };
  const block = { id: 'corrupt', text: 'Text' };
  const engine = {
    file: 'main.tex', workDir: root, blocks: [block], counters: [],
    checkpoints: new Map([[0, peer]]), isoForkBroken: new Set(), isoFailCache: new Map(),
    labelTable: new Map(), geometry: {}, chunks: new Map(),
    store: { get: () => String.raw`\documentclass{article}\begin{document}Text\end{document}` },
  };
  const coldResult = { chunks: ['verified cold result'] };
  let retries = 0;
  try {
    const result = await isoCompile(engine, {
      block, idx: 0, why: 'conversion regression', forceCold: false,
      rescueCacheKey: () => 'corrupt-key', needsRescue: () => false,
      awaitRender: () => new Promise(resolve => { finished = resolve; }),
      isoCompileCold: async () => { retries++; return coldResult; },
    });
    assert.equal(result, coldResult);
    assert.equal(retries, 1);
    assert.equal(engine.isoForkBroken.has(block.id), true);
    assert.equal(engine.chunks.size, 0);
    assert.equal(engine.isoFailCache.size, 0, 'corrupt fork must not poison the cold retry');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exact page-building aliases segment as one block and ambiguous aliases fail closed', () => {
  const direct = String.raw`\newcommand\OpenLedgerColumns{\begin{multicols}{2}}
\newcommand\CloseLedgerColumns{\end{multicols}}`;
  assert.equal(classifyDocument(direct, 'plain prose').safe, true, 'unused wrappers stay structured');
  const directBody = String.raw`\OpenLedgerColumns

first paragraph

second paragraph

\CloseLedgerColumns`;
  const directGate = classifyStructuralAliases(direct, directBody);
  assert.equal(directGate.safe, true, 'exact paired wrappers stay incremental');
  assert.equal(
    directGate.requiresShippingExact,
    false,
    'a balanced known environment is delayed only in its exact rescue block'
  );
  assert.equal(
    classifyDocument(direct, directBody).previewPolicy,
    'structured',
    'unrelated pages keep the resident structured path'
  );
  assert.equal(
    segmentBody(directBody, 0, { structuralEvents: directGate.segmentEvents }).length,
    1,
    'hidden environment boundaries keep every inner paragraph in one block'
  );

  const transitive = String.raw`\newcommand\C{\begin{longtable}{c}}
\newcommand\B{\C}
\let\A\B`;
  const transitiveBody = String.raw`\A body \end{longtable}`;
  assert.equal(
    classifyStructuralAliases(transitive, transitiveBody).safe,
    false,
    'mixed alias/literal boundaries remain conservative'
  );

  const xparse = String.raw`\NewDocumentCommand{\OpenParallel}{m}{\begin{paracol}{#1}}`;
  assert.equal(classifyDocument(xparse, String.raw`\OpenParallel{2}`).safe, false, 'xparse aliases demote');

  const customEnvironment = String.raw`\newenvironment{ledgerSpread}
    {\begin{multicols}{2}}{\end{multicols}}`;
  assert.equal(
    classifyDocument(customEnvironment, String.raw`\begin{ledgerSpread}x\end{ledgerSpread}`).safe,
    true,
    'literal custom-environment boundaries stay incremental'
  );

  assert.equal(
    classifyDocument(direct, "% \\OpenLedgerColumns\n\\verb|\\OpenLedgerColumns|").safe,
    true,
    'comments and literal payloads do not count as uses'
  );
  assert.equal(
    classifyDocument('', String.raw`\newcommand\LateOpen{\begin{multicols}{2}} text \LateOpen`).safe,
    false,
    'unpaired body-local definitions fail closed'
  );

  const nativeColumns = String.raw`\newcommand\SwitchLedgerLayout{\twocolumn}`;
  const nativeColumnsGate = classifyDocument(nativeColumns, String.raw`\SwitchLedgerLayout`);
  assert.equal(nativeColumnsGate.safe, true, 'a wrapper is not stronger than the direct column switch');
  assert.equal(nativeColumnsGate.previewPolicy, 'shipping-exact');

  const ambiguous = String.raw`\newcommand\SpreadMode{\begin{multicols}{2}}
\renewcommand\SpreadMode{\begin{paracol}{2}}`;
  assert.equal(
    classifyStructuralAliases(ambiguous, String.raw`\SpreadMode`).safe,
    false,
    'multiply-defined structural effects fail closed'
  );

  const chapterDoor = String.raw`\newcommand\ChapterDoor[1]{
    \clearpage\thispagestyle{empty}\vspace*{3cm}
    \begin{center}\Large #1\end{center}\clearpage}`;
  const chapterGate = classifyStructuralAliases(chapterDoor, String.raw`\ChapterDoor{First}`);
  assert.equal(chapterGate.safe, true, 'a self-contained forced-break wrapper is exact-page scoped');
  assert.equal(chapterGate.requiresShippingExact, false, 'ordinary forced breaks stay on the resident path');
  assert.deepEqual(chapterGate.segmentEvents[0]?.sinks, ['forced-page-break']);
  assert.deepEqual(chapterGate.scopes[0], {
    key: '\\ChapterDoor',
    sinks: ['forced-page-break'],
    scope: 'suffix',
    authority: 'resident',
    unresolved: [],
  });

  const framedCommand = String.raw`\NewDocumentCommand\Exercise{m}{
    \refstepcounter{exercise}
    \prop_gput:Nnn \g_answers_prop {\theexercise} {#1}
    \begin{tcolorbox}[breakable]#1\end{tcolorbox}}`;
  const framedGate = classifyStructuralAliases(framedCommand, String.raw`\Exercise{Question}`);
  // tex64-internal #64: untracked state cannot move the box's boundaries.
  // The call is a self-contained rescue block; ShippingChain owns its pages.
  assert.equal(framedGate.safe, true, 'a balanced box command does not veto the document');
  assert.equal(framedGate.requiresShippingExact, true, 'its unresolved commands leave the pages to ShippingChain');
  assert.deepEqual(framedGate.segmentEvents.map((event) => event.effects), [[{ kind: 'rescue', sinks: ['tcolorbox'] }]]);

  const branchBoxes = String.raw`\NewDocumentCommand\RuleBox{s m}{%
    \IfBooleanTF{#1}{\begin{tcolorbox}[title=Key]#2\end{tcolorbox}}{\begin{tcolorbox}#2\end{tcolorbox}}}`;
  assert.equal(classifyStructuralAliases(branchBoxes, String.raw`\RuleBox*{x}`).safe, true,
    'each branch opening and closing its own box is self-contained');
  const primitiveSplit = String.raw`\newcommand\Half[1]{\ifx#1y\begin{tcolorbox}\else\end{tcolorbox}\fi}`;
  assert.equal(classifyStructuralAliases(primitiveSplit, String.raw`\Half{y}`).safe, false,
    'a primitive conditional cannot open a box on one branch and close it on another');
  const primitiveWhole = String.raw`\newcommand\Maybe[1]{\ifx#1y\begin{tcolorbox}x\end{tcolorbox}\fi}`;
  assert.equal(classifyStructuralAliases(primitiveWhole, String.raw`\Maybe{y}`).safe, true);
  const openOnly = String.raw`\newcommand\Open{\prop_gput:Nnn \g_x_prop {a} {b}\begin{tcolorbox}}`;
  assert.equal(classifyStructuralAliases(openOnly, String.raw`\Open text`).safe, false,
    'a command that leaves its box open still vetoes');
  const turnsPages = String.raw`\newcommand\Wide{\Mystery\begin{landscape}x\end{landscape}}`;
  assert.equal(classifyStructuralAliases(turnsPages, String.raw`\Wide`).safe, false,
    'landscape pages stay a document-level decision');

  const unknownHelper = String.raw`\newcommand\Door{\clearpage\MysteryFormatting}`;
  const unknownGate = classifyStructuralAliases(unknownHelper, String.raw`\Door`);
  assert.equal(unknownGate.safe, false, 'unknown state is not granted resident or checkpoint authority');
  assert.equal(unknownGate.requiresShippingExact, false);
  assert.equal(unknownGate.scopes[0]?.scope, 'suffix');
  assert.equal(unknownGate.scopes[0]?.authority, 'canonical');

  const dynamicText = String.raw`\NewDocumentCommand\DeepMacro{m}{%
    \expandafter\textbf\expandafter{\csname deep@#1\endcsname}}
  \expandafter\def\csname deep@one\endcsname{Generated heading}`;
  const dynamicTextGate = classifyStructuralAliases(dynamicText, String.raw`\DeepMacro{one}`);
  assert.equal(dynamicTextGate.safe, true, 'a name registry whose entries reach no page sink is ordinary text');
  assert.equal(dynamicTextGate.requiresShippingExact, false);

  const dynamicDoor = String.raw`\NewDocumentCommand\UseDoor{m}{\csname door@#1\endcsname}
  \expandafter\def\csname door@one\endcsname{\clearpage Chapter}`;
  const dynamicDoorGate = classifyStructuralAliases(dynamicDoor, String.raw`\UseDoor{one}`);
  assert.equal(dynamicDoorGate.safe, false, 'a registry entry that breaks the page taints every lookup');
  assert.ok(dynamicDoorGate.reasons.some((reason) => /forced-page-break/.test(reason)));

  const hostileKnownEnvironment = String.raw`\renewenvironment{tcolorbox}
    {\global\output={\shipout\box255}}{}
  \newcommand\Box{\begin{tcolorbox}x\end{tcolorbox}}`;
  assert.equal(
    classifyStructuralAliases(hostileKnownEnvironment, String.raw`\Box`).safe,
    false,
    'a local environment binding overrides the familiar package name'
  );

  const unknownLocalEnvironment = String.raw`\newenvironment{Local}{\MysteryFormatting}{}
  \newcommand\Door{\clearpage\begin{Local}x\end{Local}}`;
  assert.equal(
    classifyStructuralAliases(unknownLocalEnvironment, String.raw`\Door`).safe,
    false,
    'a local environment with unknown executable code is not effect-free'
  );

  const conditionalBoundary = String.raw`\NewDocumentCommand\Gate{s}{%
    \IfBooleanTF{#1}{\begin{tcolorbox}}{\end{tcolorbox}}}`;
  assert.equal(
    classifyStructuralAliases(conditionalBoundary, String.raw`\Gate* text \Gate`).safe,
    false,
    'mutually exclusive branches are not concatenated into a false balanced boundary'
  );

  const preambleColumns = String.raw`\newcommand\Setup{\twocolumn}
  \Setup`;
  const preambleColumnsGate = classifyStructuralAliases(preambleColumns, 'body');
  assert.equal(preambleColumnsGate.safe, true);
  assert.equal(preambleColumnsGate.requiresShippingExact, true, 'executed preamble aliases affect policy');

  const rawApiAlias = String.raw`\newcommand\Install{\RawShipout\box255}`;
  assert.equal(classifyStructuralAliases(rawApiAlias, String.raw`\Install`).safe, false);

  const geometryWrite = String.raw`\newcommand\Resize{\clearpage\setlength{\textwidth}{420pt}}`;
  assert.equal(classifyStructuralAliases(geometryWrite, String.raw`\Resize`).safe, false);

  const rawOutput = String.raw`\newcommand\TakeOverPages{\output={\shipout\box255}}`;
  assert.equal(
    classifyStructuralAliases(rawOutput, String.raw`\TakeOverPages`).safe,
    false,
    'a wrapper that changes the output routine remains document-opaque'
  );

  const aliasedOutput = String.raw`\let\TakeOverPages\output`;
  assert.equal(
    classifyStructuralAliases(aliasedOutput, String.raw`\TakeOverPages`).safe,
    false,
    'primitive aliases do not hide document-global output access'
  );

  const snapshottedOutput = String.raw`\let\TakeOverPages\output
\def\output{locally harmless replacement}`;
  assert.equal(
    classifyStructuralAliases(snapshottedOutput, String.raw`\TakeOverPages`).safe,
    false,
    '\\let retains the primitive meaning captured before a later redefinition'
  );

  const dynamicOutput = String.raw`\newcommand\TakeOverPages{\csname output\endcsname={}}`;
  assert.equal(
    classifyStructuralAliases(dynamicOutput, String.raw`\TakeOverPages`).safe,
    false,
    'a literal dynamic lookup of the output primitive remains document-opaque'
  );

  const preambleTakeover = String.raw`\newcommand\TakeOverPages{\output={\shipout\box255}}
\TakeOverPages`;
  assert.equal(
    classifyStructuralAliases(preambleTakeover, 'body').safe,
    false,
    'executing a dangerous local macro in the preamble is still a document veto'
  );

  const symbolAlias = String.raw`\let\?\output
\newcommand\TakeOverPages{\?={}}`;
  assert.equal(
    classifyStructuralAliases(symbolAlias, String.raw`\TakeOverPages`).safe,
    false,
    'an unknown control symbol cannot conceal a primitive alias'
  );

  const redefinedBreak = String.raw`\renewcommand\clearpage{local formatting}
\newcommand\Door{\clearpage}`;
  assert.equal(
    classifyStructuralAliases(redefinedBreak, String.raw`\Door`).uses.length,
    0,
    'source-local bindings take precedence over a built-in command name'
  );

  assert.equal(
    classifyStructuralAliases(rawOutput, String.raw`\begin{alltt}\TakeOverPages\end{alltt}`).safe,
    false,
    'alltt executes commands and must not mask a dangerous alias'
  );

  assert.equal(
    classifyDocument('', String.raw`\verb|%| \shipout\hbox{X}`).safe,
    false,
    'a percent sign inside verb does not comment out later executable tokens'
  );
  assert.equal(
    classifyDocument('', String.raw`value=\outputpenalty`).safe,
    true,
    'reading outputpenalty is not an output-routine assignment'
  );
  assert.equal(
    classifyDocument(String.raw`\def\output{\relax}`, 'body').safe,
    false,
    'redefining an implicitly invoked page API is unsafe even without a literal call'
  );

  const allttBox = String.raw`\newcommand\Box{\begin{tcolorbox}x\end{tcolorbox}}`;
  const allttBody = String.raw`\begin{alltt}
\Box
\end{alltt}`;
  const allttGate = classifyStructuralAliases(allttBox, allttBody);
  const allttSegments = segmentBody(allttBody, 0, { structuralEvents: allttGate.segmentEvents });
  assert.deepEqual(allttSegments[0]?.structuralSinks, ['tcolorbox'], 'alltt passes executable aliases to rescue');
});

test('shipping-exact edits publish source immediately without resident page patches', () => {
  const order = [];
  const engine = {
    rev: 7,
    srcRev: 11,
    backendName: 'checkpoint',
    mode: 'structured',
    modeReasons: [],
    previewPolicy: 'shipping-exact',
    previewReasons: ['certified structural alias: \\Open -> multicols'],
    blocks: [{ id: 'b1' }, { id: 'b2' }],
    pages: [{ number: 1 }],
    checkpoints: new Map([[0, {}]]),
    pendingChain: null,
    verifyState: null,
    diagnostics: [],
    canonical: {
      schedule(source, rev) { order.push(['canonical', source, rev]); },
      info() { return { id: 3, rev: 11, pageCount: 42 }; },
    },
    getFontManifest() { return []; },
  };
  const timer = {
    laps: [],
    lap(name) { this.laps.push(name); },
    done() { return { totalUs: 120 }; },
  };
  const report = finalizeShippingExactUpdate(engine, {
    text: 'snapshot-12',
    editLabel: 'main.tex:8517:1-8517:1',
    dirtySource: new Set(['b2']),
    firstDirty: 1,
    rebooted: false,
    diagnostics: [],
    timer,
    callbacks: {
      queueChainWork(kind, from, labels) {
        engine.pendingChain = { kind, from, labels: new Set(labels) };
      },
      shipUpdate(source) { order.push(['ship', source, engine.srcRev]); },
      scheduleBackground(from) { order.push(['background', from, engine.srcRev]); },
      fidelitySummary() { return {}; },
    },
  });
  assert.equal(report.srcRev, 12);
  assert.equal(report.stats.blocksTypeset, 0);
  assert.equal(report.stats.chainVerdict, 'shipping-deferred');
  assert.deepEqual(report.patches, []);
  assert.deepEqual(report.dirtyPages, []);
  assert.equal(report.stats.pageCount, 42, 'last exact page tree remains the presentation authority');
  assert.deepEqual(order, [
    ['ship', 'snapshot-12', 12],
    ['canonical', 'snapshot-12', 12],
    ['background', 1, 12],
  ]);
});

test('shipping-exact foreground admission is limited to independent plain paragraphs', () => {
  const oldBlock = {
    id: 'b1', start: 20, end: 55, text: 'ordinary prose here\ncontinued prose',
    galley: { items: [] }, fidelity: { level: 'safe-glyph' },
    structuralSinks: [],
  };
  const block = { ...oldBlock, end: 56, text: 'ordinary prose! here\ncontinued prose' };
  const before = `${'x'.repeat(20)}${oldBlock.text}`;
  const after = `${'x'.repeat(20)}${block.text}`;
  const context = {
    file: 'main.tex', start: 34, end: 34, replacement: '!',
    before, after, baseSrcRev: 7,
  };
  const engine = {
    file: 'main.tex', srcRev: 7, blocks: [block], pendingChain: null,
  };
  assert.deepEqual(classifyResidentEdit(engine, {
    text: after,
    editContext: context,
    oldBlocks: [oldBlock],
    dirtySource: new Set(['b1']),
    rebooted: false,
  }), { kind: 'probe', blockId: 'b1' });

  const atomicOld = {
    ...oldBlock,
    text: '\\begin{multicols}{2}\nordinary prose here\n\\end{multicols}',
    end: 20 + '\\begin{multicols}{2}\nordinary prose here\n\\end{multicols}'.length,
  };
  const atomicBlock = { ...atomicOld, text: atomicOld.text.replace('prose', 'prose!'), end: atomicOld.end + 1 };
  const atomicBefore = `${'x'.repeat(20)}${atomicOld.text}`;
  const atomicAfter = `${'x'.repeat(20)}${atomicBlock.text}`;
  assert.deepEqual(classifyResidentEdit({ ...engine, blocks: [atomicBlock] }, {
    text: atomicAfter,
    editContext: {
      ...context,
      start: atomicBefore.indexOf('prose') + 5,
      end: atomicBefore.indexOf('prose') + 5,
      before: atomicBefore,
      after: atomicAfter,
    },
    oldBlocks: [atomicOld],
    dirtySource: new Set(['b1']),
    rebooted: false,
  }), { kind: 'exact-only', reason: 'atomic-layout-region' });
});

test('mixed heavy document resumes exact waves from visible edits in rich TeX contexts', opts, async () => {
  const sourcePath = fileURLToPath(
    new URL('../corpus/14-mixed-heavy-columns.tex', import.meta.url)
  );
  const previousWaveCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
  const waveCutoffMs = Number(
    process.env.TDOM_TEST_WAVE_CUTOFF ?? previousWaveCutoff ?? 700
  );
  process.env.TDOM_SHIP_WAVE_CUTOFF = String(waveCutoffMs);
  rmSync(WORK3, { recursive: true, force: true });
  const chain = new ShippingChain({ workDir: WORK3, docDir: fileURLToPath(new URL('../corpus', import.meta.url)) });
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  try {
    let source = readFileSync(sourcePath, 'utf8');
    let publishedSource = source;
    await chain.open(source);
    const baselineStarted = Date.now();
    while ((!chain.info().baselineReady || !chain.info().done) && Date.now() - baselineStarted < 120_000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(chain.info().error, null, `shipping baseline failed: ${chain.info().error}`);
    assert.equal(chain.info().baselineReady, true, 'mixed exact baseline certified');
    assert.ok(chain.info().pages >= 6, `stress source spans real pages (${chain.info().pages})`);
    assert.ok(chain.checkpoints.get(0)?.alive, 'body-root checkpoint is ready before first user unit');

    const scenarios = [
      ['first-page prose', 'PROSEMARKA', 'PROSEMARKB', true],
      ['tcolorbox body', 'BOXMARKA', 'BOXMARKB', true],
      ['table cell', 'TABLEMARKA', 'TABLEMARKB', true],
      ['macro-wrapped multicols', 'COLMARKA', 'COLMARKB', true],
      ['TikZ node argument', 'NODEMARKA', 'NODEMARKB', true],
      ['ordinary prose', 'TAILPROSEA', 'TAILPROSEB', true],
      ['tail tcolorbox', 'TAILBOXA', 'TAILBOXB', true],
      ['tail footnote argument', 'TAILNOTEA', 'TAILNOTEB', true],
      ['captured multi-page argument', 'CAPTUREMARKA', 'CAPTUREMARKB', true],
      // tex64-internal #64: a letter typed inside math replays like prose;
      // the raster comparison below proves the published PDF exact.
      ['math token', 'n(n+1)', 'm(n+1)', true],
      // Caption text is a moving argument and changes the \@writefile{lof}
      // line of the .aux. This document has no \listoffigures: no run opens
      // the .lof, so nothing was or will be set from that line, and the
      // raster comparison below holds the wave to a fresh LuaLaTeX process.
      ['float caption argument', 'CAPTIONMARKA', 'CAPTIONMARKB', true],
      // A label the retained prefix reads back (Figure~\ref on an earlier
      // page). The tail may execute, but it must not replace the visible
      // authority while that prefix was built from the old auxiliary-file
      // universe.
      ['float label read back', '\\label{fig:mixed-heavy}', '\\label{fig:mixed-heavy-renamed}', false],
    ];
    for (const [label, before, after, expectWave] of scenarios) {
      assert.ok(source.includes(before), `${label}: source marker exists`);
      const next = source.replace(before, after);
      const capturedUnitPage = label === 'captured multi-page argument'
        ? Math.min(
            ...chain.ships
              .filter((ship) => chain.lines[ship.nline - 1]?.includes(before))
              .map((ship) => ship.page)
          )
        : null;
      const started = Date.now();
      const outcome = chain.resume(next);
      assert.equal(outcome.mode, 'resumed', `${label}: ${JSON.stringify(outcome)}`);
      if (label === 'captured multi-page argument') {
        assert.ok(Number.isFinite(capturedUnitPage), 'captured unit spans a shipped page');
        assert.ok(
          outcome.fromPage <= capturedUnitPage,
          `resume cut ${outcome.fromPage} precedes captured-token checkpoint ${capturedUnitPage}`
        );
      }
      const generation = chain.info().gen;
      while (
        !waves.some((wave) => wave.gen === generation) &&
        !chain.info().rejectReason &&
        Date.now() - started < 5_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const wave = waves.find((candidate) => candidate.gen === generation);
      if (!expectWave) {
        assert.equal(wave, undefined, `${label}: changed auxiliary output must not be promoted`);
        assert.equal(chain.info().rejectReason, 'output-manifest-changed');
        console.log(`    mixed shipping ${label}: fail-closed on changed output manifest`);
        source = next;
        continue;
      }
      assert.ok(wave, `${label}: exact wave missed the configured cutoff (${JSON.stringify(chain.info())})`);
      assert.ok(wave.elapsedMs < waveCutoffMs, `${label}: exact wave took ${wave.elapsedMs}ms`);
      // (a wave shown from where its replay met the displayed run: the
      // generation's complete PDF is there once that replay has read on to the end)
      while (!(chain.done && chain.info().waveReady === true) && !chain.err && Date.now() - started < 30_000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(chain.info().waveReady, true, `${label}: the replay read on to the end`);
      const pdf = chain.info().completePdf;
      assert.ok(pdf, `${label}: complete PDF published`);
      if (label !== 'math token') {
        const { stdout } = await promisify(execFile)('pdftotext', [pdf, '-'], { timeout: 30_000 });
        assert.match(stdout, new RegExp(after), `${label}: certified PDF contains the edit`);
      }
      console.log(`    mixed shipping ${label}: page ${outcome.fromPage}, ${wave.elapsedMs}ms`);
      source = next;
      publishedSource = next;
    }

    const truthWork = `${WORK3}-truth`;
    const shipRaster = `${WORK3}-ship-raster`;
    const truthRaster = `${WORK3}-truth-raster`;
    for (const dir of [truthWork, shipRaster, truthRaster]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(`${truthWork}/main.tex`, publishedSource);
    await promisify(execFile)(
      'lualatex',
      ['--shell-escape', '-interaction=nonstopmode', '-halt-on-error', 'main.tex'],
      { cwd: truthWork, timeout: 120_000 }
    );
    await Promise.all([
      promisify(execFile)(
        'pdftocairo',
        ['-png', '-r', '96', chain.info().completePdf, `${shipRaster}/page`],
        { timeout: 120_000 }
      ),
      promisify(execFile)(
        'pdftocairo',
        ['-png', '-r', '96', `${truthWork}/main.pdf`, `${truthRaster}/page`],
        { timeout: 120_000 }
      ),
    ]);
    const rasterHashes = (dir) => readdirSync(dir)
      .filter((name) => name.endsWith('.png'))
      .sort()
      .map((name) => createHash('sha256').update(readFileSync(`${dir}/${name}`)).digest('hex'));
    assert.deepEqual(
      rasterHashes(shipRaster),
      rasterHashes(truthRaster),
      'resumed complete PDF raster-matches a fresh LuaLaTeX process on every page'
    );

    const rejectedGeneration = chain.info().gen;
    const unsafe = [
      ['comment text', source.replace('COMMENTMARKA', 'COMMENTMARKB')],
      ['control-word splice', source.replace('\\section{Combined tail}', '\\sectiom{Combined tail}')],
      ['TeX special character', source.replace('TAILPROSEB', 'TAILPROS{B')],
      ['verbatim payload', source.replace('VERBATIMMARKA', 'VERBATIMMARKB')],
    ];
    for (const [label, next] of unsafe) {
      assert.notEqual(next, source, `${label}: fixture mutation exists`);
      assert.deepEqual(
        chain.resume(next),
        { mode: 'reboot-needed', reason: 'non-plain-edit' },
        `${label}: replay admission fails closed`
      );
      assert.equal(chain.info().gen, rejectedGeneration, `${label}: no generation forked`);
      assert.equal(chain.source, source, `${label}: certified source remains untouched`);
    }
  } finally {
    if (previousWaveCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
    else process.env.TDOM_SHIP_WAVE_CUTOFF = previousWaveCutoff;
    await chain.close();
    for (const dir of [WORK3, `${WORK3}-truth`, `${WORK3}-ship-raster`, `${WORK3}-truth-raster`]) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('newif-created conditionals close without weakening package-macro conservatism', () => {
  assert.equal(sourceClosure(String.raw`\newif\ifLedgerWide
\ifLedgerWide wide\else narrow\fi`).closed, true);
  assert.equal(sourceClosure(String.raw`\ifthenelse{a}{b}{c}`).closed, true);
  assert.equal(sourceClosure(String.raw`\ifnum 1=1 unfinished`).closed, false);
});

test('loop repeat closes only its own pending conditional', () => {
  assert.equal(sourceClosure(String.raw`\newcommand{\lines}[1]{\loop\ifnum\count0<#1 x\repeat}`).closed, true);
  assert.equal(sourceClosure(String.raw`\iftrue\loop\ifnum1<2 {\loop\ifnum2<3 x\repeat}\repeat\fi`).closed, true);
  for (const text of [String.raw`\loop\ifnum1<2 x`, String.raw`\loop x\repeat`,
    String.raw`\iftrue\loop x\repeat`, String.raw`\loop\iftrue\iftrue x\repeat`]) {
    assert.equal(sourceClosure(text).closed, false, text);
  }
});

const para = (s) =>
  `${s} paragraph with enough plain words to make a couple of real lines ` +
  `of typeset material for the measurement to mean something at all.`;

function makeDoc() {
  const L = [];
  L.push('\\documentclass{article}');
  L.push('\\usepackage{amsmath}');
  L.push('\\begin{document}');
  L.push('');
  L.push('\\newcommand{\\foo}{alpha-value}');
  L.push('');
  L.push('\\section{Alpha}\\label{sec:alpha}');
  L.push('');
  L.push(para('Opening alpha'));
  L.push('');
  L.push(para('Second alpha crossref to Section~\\ref{sec:gamma} ahead in'));
  L.push('');
  L.push('\\begin{equation}\\label{eq:one}');
  // (a PDF literal: a formula that still needs its exact picture, display-list.js `outline` draws the others)
  L.push('  a^2 + b^2 = c^2\\pdfextension literal{0 g}');
  L.push('\\end{equation}');
  L.push('');
  L.push('A displayed odd-function explanation begins here.');
  L.push('\\[');
  L.push('  h(x)=x^3-2x\\pdfextension literal{0 g}');
  L.push('\\]');
  L.push('is paired with');
  L.push('\\[');
  L.push('  h(-x)=-h(x)');
  L.push('\\]');
  L.push('and ends here.');
  L.push('');
  L.push(para('Macro user says \\foo{} inline in a normal'));
  L.push('');
  L.push('\\section{Beta}\\label{sec:beta}');
  L.push('');
  L.push(para('MIDWORD beta one'));
  L.push('');
  L.push(para('Beta two'));
  L.push('');
  L.push(para('Beta three'));
  L.push('');
  L.push('\\section{Gamma}\\label{sec:gamma}');
  L.push('');
  L.push(para('Gamma one refers to~\\eqref{eq:one} inside'));
  L.push('');
  L.push(para('Gamma two'));
  L.push('');
  L.push('\\section{Delta}\\label{sec:delta}');
  L.push('');
  for (let k = 0; k < 6; k++) {
    L.push(para(`Delta filler ${k}`));
    L.push('');
  }
  L.push('\\begin{align*}');
  L.push('u &= v \\\\[2mm]');
  L.push('w &= z');
  L.push('\\end{align*}');
  L.push('');
  L.push('\\section{Epsilon}\\label{sec:eps}');
  L.push('');
  L.push(para('Epsilon one'));
  L.push('');
  L.push(para('TAILWORD epsilon final'));
  L.push('');
  L.push('\\end{document}');
  L.push('');
  return L.join('\n');
}

/** Wait until the engine has nothing left to do (chain work, rescues). */
async function drain(eng, timeoutMs = 120_000) {
  const t0 = Date.now();
  for (;;) {
    await eng.bgTask?.catch?.(() => {});
    // rescuePumping: an in-flight async rescue is invisible to
    // rescueQueue.size alone (the pump dequeues before compiling)
    const busy =
      eng.pendingChain || eng.bgActive || eng.rescuePumping || (eng.rescueQueue?.size ?? 0) > 0;
    if (!busy) {
      await new Promise((r) => setTimeout(r, 400));
      if (
        !eng.pendingChain &&
        !eng.bgActive &&
        !eng.rescuePumping &&
        (eng.rescueQueue?.size ?? 0) === 0
      )
        return;
    } else {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(
        `drain timeout (pendingChain=${JSON.stringify(eng.pendingChain)} rescues=${eng.rescueQueue?.size})`
      );
    }
  }
}

/** Lineage-independent identity of the whole document state. */
const signature = (eng) => eng.blocks.map((b) => `${b.galleyHash}|${b.stateVec}`);

test('anchor candidate ranges reject sparse deadline-stopped results', () => {
  const partial = Array(19);
  for (let index = 0; index < 8; index++) partial[index] = [{ line: index + 28 }];
  assert.equal(flattenCompleteAnchorCandidateGroups(partial, 19), null,
    'sparse holes are missing queries, not a complete eight-line result');
  const complete = Array.from({ length: 19 }, (_, index) => [{ line: index + 28 }]);
  assert.equal(flattenCompleteAnchorCandidateGroups(complete, 19).length, 19);
});

test('mixed frame diagnostics report paths without values and stay bounded', () => {
  const frame = (items, height = 120) => JSON.stringify([
    null, true, 400, height, items, [], [], [], [], [], 'trail',
  ]);
  const before = Array.from({ length: 20 }, (_, index) => ({ k: 'box', h: index }));
  const after = before.map((item) => ({ ...item, h: item.h + 1 }));
  const difference = mixedGalleyFrameDifference(frame(before), frame(after));
  assert.equal(difference.changedFieldCount, 20);
  assert.equal(difference.changedFieldPaths.length, 12);
  assert.deepEqual(difference.changedFieldPaths.slice(0, 2), ['items[0].h', 'items[1].h']);
  assert.equal(difference.unexaminedFieldPath, null);
  assert.equal(difference.serializationOnly, false);
  assert.equal(difference.truncated, true);
  assert.equal(JSON.stringify(difference).includes('"h":'), false,
    'diagnostics include field paths, never changed values');
  const opaqueRuns = Array.from({ length: 1000 }, (_, index) => ({
    t: `opaque-${index}`, x: index, w: 5, s: 10, f: 'body', c: '#000000',
  }));
  const skippedBefore = [{ k: 'box', h: 40, d: 0, runs: opaqueRuns }, { k: 'box', h: 8, d: 2 }];
  const skippedAfter = structuredClone(skippedBefore);
  skippedAfter[1].h = 9;
  const skipped = mixedGalleyFrameDifference(frame(skippedBefore), frame(skippedAfter, 121));
  assert.deepEqual(skipped.changedFieldPaths.slice(0, 2), ['height', 'items[1].h'],
    'top-level and line geometry survive a huge unchanged opaque prefix');
  assert.equal(skipped.unexaminedFieldPath, null);
  const largeBefore = Array.from({ length: 9000 }, () => ({ k: 'box', h: 8, d: 2 }));
  const largeAfter = structuredClone(largeBefore);
  largeAfter.at(-1).h = 9;
  const capped = mixedGalleyFrameDifference(frame(largeBefore), frame(largeAfter));
  assert.equal(capped.changedFieldCount, 0);
  assert.match(capped.unexaminedFieldPath, /^items\[\d+\]/,
    'the traversal cap records where comparison stopped');
  assert.equal(capped.truncated, true);
  assert.equal(mixedGalleyFrameDifference(
    frame([{ k: 'box', h: 8 }]),
    frame([{ h: 8, k: 'box' }])
  ).serializationOnly, true, 'key-order-only serialization changes remain explicit');
});

test('caret readiness requires complete canonical candidates and paint', () => {
  assert.deepEqual(warmCanonicalProofOutcome(null, null),
    { status: 'proof-unavailable', reason: 'sync-prefetch-incomplete' });
  assert.deepEqual(warmCanonicalProofOutcome([], []),
    { status: 'proof-unavailable', reason: 'no-sync-candidates' });
  assert.deepEqual(warmCanonicalProofOutcome([{ page: 1 }], null),
    { status: 'proof-unavailable', reason: 'paint-prefetch-incomplete' });
  assert.deepEqual(warmCanonicalProofOutcome([{ page: 1 }], [{ page: 1 }]),
    { status: 'ready', reason: null });
});

test('child anchor read proof rejects aliases and untracked project readers', () => {
  const root = path.resolve('/project/main.tex');
  const child = path.resolve('/project/content/chapter.tex');
  const stale = path.resolve('/project/content/old.tex');
  const source = String.raw`\documentclass{article}
\begin{document}
\input{content/chapter}
\end{document}`;
  const read = {
    actualPath: child, readPath: child, command: 'input', raw: 'content/chapter',
    depth: 0, parentFile: root, rootUnit: 1,
  };
  const includes = new Map([
    [child, { text: 'Visible child prose.\n' }],
    [stale, { text: String.raw`\input{\dynamic}` }],
  ]);
  const proof = singleLiteralChildReadProof({
    source, sourceFile: root, targetFile: child, trace: [read], includes, inputEpoch: 9,
  });
  assert.equal(proof?.targetFile, child);
  assert.equal(proof?.inputEpoch, 9);
  assert.equal(proof?.source, source);

  const dynamicBefore = source.replace('\\input{content/chapter}',
    String.raw`\input{\dynamic}
\input{content/chapter}`);
  const dynamicAfter = source.replace('\\input{content/chapter}',
    String.raw`\input{content/chapter}
\input{\dynamic}`);
  for (const unsafeSource of [dynamicBefore, dynamicAfter]) {
    assert.equal(singleLiteralChildReadProof({
      source: unsafeSource, sourceFile: root, targetFile: child,
      trace: [read], includes, inputEpoch: 9,
    }), null, 'a dynamic reader before or after the target is not accounted');
  }

  assert.equal(singleLiteralChildReadProof({
    source, sourceFile: root, targetFile: child,
    trace: [read], includes: new Map([[child, { text: String.raw`\input{\dynamic}` }]]),
    inputEpoch: 9,
  }), null, 'a dynamic reader inside a reached child is not accounted');
  assert.equal(singleLiteralChildReadProof({
    source: source.replace('\\end{document}', '\\input{content/../content/chapter}\n\\end{document}'),
    sourceFile: root,
    targetFile: child,
    trace: [read, { ...read, raw: 'content/../content/chapter', rootUnit: 2 }],
    includes,
    inputEpoch: 9,
  }), null, 'a second alias to the same child is ambiguous');
});

test('a saved child overlay removal retains only one proven plain edit', () => {
  const child = path.resolve('/project/content/chapter.tex');
  const before = 'Alpha reference prose';
  const edited = 'Alpha evidence prose';
  const overlay = { filePath: child, text: edited };
  assert.deepEqual(classifyChildInputMutation({ overlays: [overlay] }), {
    mutation: { kind: 'overlay', filePath: child, text: edited },
    reason: null,
  });
  const removed = classifyChildInputMutation({ removeOverlays: [child] });
  assert.deepEqual(removed, {
    mutation: { kind: 'remove-overlay', filePath: child },
    reason: null,
  });
  const now = 10_000_000;
  assert.equal(canonicalAnchorClientEditTimestamp(now - 500, now), now - 500);
  assert.equal(canonicalAnchorClientEditTimestamp(null, now), null,
    'a missing timestamp is never coerced to the Unix epoch');
  assert.equal(canonicalAnchorClientEditTimestamp(now - 60_001, now), null,
    'an old client timestamp cannot authorize an autosave exception');
  assert.equal(canonicalAnchorClientEditTimestamp(now + 1_001, now), null,
    'a future client timestamp cannot authorize an autosave exception');
  assert.equal(isOwnAutosavePlainInput({
    readPathIsLogical: true,
    diskText: edited,
    requestedText: edited,
    diskMtimeMs: now,
    clientEditAtEpochMs: null,
  }), false, 'the existing-overlay autosave exception requires an explicit finite timestamp');
  assert.equal(isOwnAutosavePlainInput({
    readPathIsLogical: true,
    diskText: edited,
    requestedText: edited,
    diskMtimeMs: now,
    clientEditAtEpochMs: now - 500,
  }), true, 'the existing-overlay exception accepts matching bytes saved after the edit');
  assert.deepEqual(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: before,
    priorReadText: before,
    diskText: edited,
    diskMtimeMs: 1_010,
    clientEditAtEpochMs: 1_000,
  }), {
    delta: singlePlainTextDelta(before, edited),
    reason: null,
  });

  // Returning to the canonical base and redoing the same replacement are
  // both ordinary plain deltas; lineage decides which frozen base to reuse.
  assert.ok(removedOverlayPlainTextDelta({
    priorText: edited,
    activeOverlayText: edited,
    priorReadText: edited,
    diskText: before,
    diskMtimeMs: 2_010,
    clientEditAtEpochMs: 2_000,
  }).delta);
  assert.ok(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: before,
    priorReadText: before,
    diskText: edited,
    diskMtimeMs: 3_010,
    clientEditAtEpochMs: 3_000,
  }).delta);

  assert.equal(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: before,
    priorReadText: before,
    diskText: String.raw`Alpha \\write evidence`,
    diskMtimeMs: 1_010,
    clientEditAtEpochMs: 1_000,
  }).delta, null, 'unsafe TeX is not a plain anchor edit');
  assert.equal(classifyChildInputMutation({ removeOverlays: [child, '/project/other.tex'] }).mutation, null,
    'multiple removals are never one witnessed child edit');
  assert.equal(classifyChildInputMutation({ rootChanged: true, removeOverlays: [child] }).mutation, null,
    'a root edit cannot be combined with a child removal anchor');
  assert.equal(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: before,
    priorReadText: before,
    diskText: edited,
    diskMtimeMs: 999,
    clientEditAtEpochMs: 1_000,
  }).delta, null, 'disk bytes older than the keystroke are rejected');
  assert.equal(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: 'other prior bytes',
    priorReadText: before,
    diskText: edited,
    diskMtimeMs: 1_010,
    clientEditAtEpochMs: 1_000,
  }).delta, null, 'the removed overlay must equal the resident prior input');
  assert.equal(removedOverlayPlainTextDelta({
    priorText: before,
    activeOverlayText: before,
    priorReadText: 'stale physical overlay bytes',
    diskText: edited,
    diskMtimeMs: 1_010,
    clientEditAtEpochMs: 1_000,
  }).delta, null, 'the physical pre-removal input must equal the resident prior bytes');
});

test('one wholly-owned child prose edit keeps a frozen canonical input lineage', () => {
  const child = path.resolve('/project/content/chapter.tex');
  const diskInput = path.resolve('/project/content/chapter.tex');
  const line = (text) => ({
    k: 'box', w: 100, h: 8, d: 2,
    runs: [{ t: text, x: 0, w: 60, s: 10, f: 'body', dy: 0 }],
  });
  const galley = (text) => ({
    items: [line(text)], floats: [], events: [], labels: [], refs: [], toclines: [],
  });
  const oldBlock = {
    id: 'child-prose', file: child, start: 0, end: 11, text: 'Alpha prose',
    sourceStart: { line: 31, column: 1 }, sourceEnd: { line: 31, column: 12 },
    fidelity: { level: 'safe-glyph' }, stateVec: '[1,2,3,4,5,6,7,8]',
    editRegions: [{ kind: 'text', contentStart: 0, contentEnd: 11 }],
    galley: galley('Alpha'),
  };
  const dom = {
    id: oldBlock.id, file: child, span: null,
    source: { file: child, start: oldBlock.sourceStart, end: oldBlock.sourceEnd },
  };
  const certificate = {
    id: 7, rev: 10, inputEpoch: 4, pdfHash: 'pdf-a', synctexHash: 'sync-a',
  };
  const firstEdit = { ...singlePlainTextDelta('Alpha prose', 'Alpha prose B'),
    file: child, canonicalInputPath: diskInput };
  const baseSnapshot = captureCanonicalAnchorBase({
    blocks: [oldBlock], domBlocks: [dom], edit: firstEdit, certificate,
  });
  assert.deepEqual(baseSnapshot?.span, { start: 0, end: 11 },
    'the child-local range stays private while the public DOM span remains null');
  assert.equal(dom.span, null);
  assert.equal(baseSnapshot?.canonicalInputPath, diskInput,
    'SyncTeX queries retain the pre-overlay physical input name');

  const report = (srcRev, text) => ({
    mode: 'structured', previewPolicy: 'canonical-anchor', srcRev,
    canonical: { id: 7, rev: 10, pageCount: 316 }, stats: { pageCount: 134 },
    dirtySourceNodes: ['src-child-prose'],
    patches: [{ type: 'replace-page', page: 52, displayList: { commands: [
      { op: 'glyphs', src: 'child-prose', line: 0, x: 72, y: 600, w: 60,
        gh: 8, gd: 2, size: 10, text },
    ] } }],
  });
  const current = (text) => ({
    ...oldBlock, end: text.length, text,
    editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length }],
    galley: galley(text.endsWith('B') ? 'Bravo' : text.endsWith('C') ? 'Charlie' : 'Alpha'),
  });
  const firstPlan = planTerminalCanonicalAnchor({
    blocks: [current('Alpha prose B')], domBlocks: [dom], report: report(11, 'Bravo'),
    geometry: { textheight: 680 }, edit: firstEdit, baseSnapshot, inputEpoch: 5,
  });
  assert.equal(firstPlan?.baseSnapshot, baseSnapshot);
  assert.equal(firstPlan?.inputEpoch, 5);

  // Content identity rebound the generation to this very revision (the edit
  // restored compiled bytes): the exact pages already cover the source.
  const currentDiagnostics = {};
  const currentPlan = planTerminalCanonicalAnchor({
    blocks: [current('Alpha prose B')], domBlocks: [dom],
    report: { ...report(11, 'Bravo'), canonical: { id: 7, rev: 11, pageCount: 316 } },
    geometry: { textheight: 680 }, edit: firstEdit, baseSnapshot, inputEpoch: 5,
    diagnostics: currentDiagnostics,
  });
  assert.equal(currentPlan, null);
  assert.equal(currentDiagnostics.reason, 'canonical-current');

  const secondEdit = { ...singlePlainTextDelta('Alpha prose B', 'Alpha prose C'), file: child };
  const secondPlan = planTerminalCanonicalAnchor({
    blocks: [current('Alpha prose C')], domBlocks: [dom], report: report(12, 'Charlie'),
    geometry: { textheight: 680 }, edit: secondEdit, inputEpoch: 6,
    lineage: {
      blockId: firstPlan.blockId, baseGeneration: firstPlan.baseGeneration,
      baseRev: firstPlan.baseRev, lastSrcRev: firstPlan.srcRev, baseSnapshot,
    },
  });
  assert.equal(secondPlan?.baseSnapshot, baseSnapshot,
    'rapid B→C continues from immutable A rather than treating B as canonical');
  assert.equal(secondPlan?.baseSnapshot.canonicalInputPath, diskInput);

  const restoredEdit = {
    ...singlePlainTextDelta('Alpha prose B', 'Alpha prose'),
    file: child,
    inputTransition: 'remove-overlay',
  };
  const restoredPlan = planTerminalCanonicalAnchor({
    blocks: [current('Alpha prose')], domBlocks: [dom], report: report(12, 'Alpha'),
    geometry: { textheight: 680 }, edit: restoredEdit, inputEpoch: 6,
    lineage: {
      blockId: firstPlan.blockId, baseGeneration: firstPlan.baseGeneration,
      baseRev: firstPlan.baseRev, lastSrcRev: firstPlan.srcRev, baseSnapshot,
      changedLines: firstPlan.changedLines,
    },
  });
  assert.ok(restoredPlan, 'autosave/removal can restore the exact frozen child base');
  const redoEdit = {
    ...singlePlainTextDelta('Alpha prose', 'Alpha prose B'),
    file: child,
    inputTransition: 'remove-overlay',
  };
  const redoPlan = planTerminalCanonicalAnchor({
    blocks: [current('Alpha prose B')], domBlocks: [dom], report: report(13, 'Bravo'),
    geometry: { textheight: 680 }, edit: redoEdit, inputEpoch: 7,
    lineage: {
      blockId: restoredPlan.blockId, baseGeneration: restoredPlan.baseGeneration,
      baseRev: restoredPlan.baseRev, lastSrcRev: restoredPlan.srcRev, baseSnapshot,
      changedLines: restoredPlan.changedLines,
    },
  });
  assert.ok(redoPlan, 'redo after an exact-base removal keeps the same child lineage');

  assert.equal(captureCanonicalAnchorBase({
    blocks: [oldBlock, { ...oldBlock, id: 'duplicate-instance' }],
    domBlocks: [dom], edit: firstEdit, certificate,
  }), null, 'repeated child ownership is ambiguous');
  assert.equal(captureCanonicalAnchorBase({
    blocks: [oldBlock, { ...oldBlock, id: 'mixed-owner',
      sourceParts: [{ file: child, at: 0, to: 11, start: 0, end: 11 }] }],
    domBlocks: [dom], edit: firstEdit, certificate,
  }), null, 'mixed sourceParts never acquire a private anchor span');
  assert.equal(captureCanonicalAnchorBase({
    blocks: [oldBlock], domBlocks: [dom],
    edit: { ...firstEdit, file: path.resolve('/project/content/sibling.tex') }, certificate,
  }), null, 'an unrelated child cannot reuse this resident witness');
  assert.equal(singlePlainTextDelta('plain prose', 'plain \\write prose'), null);
});

test('a prose line inside a mixed block anchors only while everything else is unchanged', () => {
  // heading box, two prose lines, a toc marker and a framed box, as a
  // \subsection + paragraph + tcolorbox block harvests
  const prose = (text, h = 8, ca, d = 2) => ({ k: 'box', w: 400, h, d, ...(ca ? { ca: 1 } : {}),
    runs: [{ t: text, x: 0, w: 10 * text.length, s: 10, f: 'body', dy: 0 }] });
  const opaque = (text) => ({ k: 'box', w: 400, h: 40, d: 0, runs: [
    { t: text, x: 10, w: 60, s: 10, f: 'body', dy: 0 },
    { t: `${text} inside`, x: 10, w: 80, s: 10, f: 'body', dy: 14 },
  ] });
  // epochs: the heading, then the paragraph (its glue and both lines), then
  // the toc marker and the frame, each moved by its own build_page
  const baseTrailMarks = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
  const galley = ({ second = 'Bravo', frame = 'Framed', toc = 'Heading', h, d, height = 120,
    alpha = 'Alpha', alphaH, active, ca, trail = 'trail', trailMarks = baseTrailMarks,
    epochs = [1, 2, 2, 2, 2, 3, 3], alphaFx, frameFx, paintLate } = {}) => ({
    gfx: true, w: 400, h: height, closure: 'native', ...(active ? { tdomActive: active } : {}),
    items: [opaque('Heading'), { k: 'glue', a: 4 }, { ...prose(alpha, alphaH), ...(alphaFx ? { fx: alphaFx } : {}) },
      { k: 'glue', a: 3 }, prose(second, h, ca, d), { k: 'tl', n: 0 },
      { ...opaque(frame), ...(frameFx ? { fx: frameFx } : {}) }],
    epochs, trail, trailMarks, ...(paintLate ? { paintLate } : {}),
    floats: [], events: [], labels: [], refs: [],
    toclines: [['toc', 'subsection', toc]],
  });
  const fidelity = (flags = 0) => ({ level: 'exact-preview-required', itemFlags: [1, 0, 0, 0, flags, 0, 1] });
  const text = 'Alpha prose Bravo';
  const oldBlock = {
    id: 'mixed', start: 0, end: text.length, text, stateVec: '[1,2,3,4,5,6,7,8]',
    needsRender: true, fidelity: fidelity(), galley: galley(),
    editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length }],
  };
  const dom = { id: 'mixed', span: { start: 0, end: text.length },
    source: { file: 'main.tex', start: { line: 20, column: 1 }, end: { line: 22, column: 1 } } };
  const certificate = { id: 3, rev: 5, inputEpoch: 1, pdfHash: 'pdf', synctexHash: 'sync' };
  const known = { pre_shipout_filter: ['ltj.direction', 'luacolor.process'],
    hpack_filter: ['luaotfload.node_processor', 'ltj.main', 'add underlines to list'] };
  const geometry = { textheight: 680, paintCallbacks: known };
  const paintContext = { fonts: new Map([['body', { tier: 'native', family: 'f-body' }]]) };
  const edit = singlePlainTextDelta(text, `${text}X`);
  const base = captureCanonicalAnchorBase({ blocks: [oldBlock], domBlocks: [dom], edit, certificate });
  assert.equal(typeof base?.frame, 'string', 'a mixed block freezes its opaque frame');
  assert.deepEqual(base.lineWitnesses.map((line) => line?.index ?? null), [null, 1, 2, null]);

  const report = { mode: 'structured', srcRev: 6, canonical: { id: 3, rev: 5, pageCount: 40 },
    stats: { pageCount: 38 }, dirtySourceNodes: ['src-mixed'],
    patches: [{ type: 'replace-page', page: 12, displayList: { commands: [
      { op: 'glyphs', src: 'mixed', line: 2, x: 72, y: 300, w: 60, gh: 8, gd: 2, size: 10, text: 'BravoX' },
    ] } }] };
  const plan = (changes = {}, flags = 0, context = {}) => planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, end: text.length + 1, text: `${text}X`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      fidelity: fidelity(flags), galley: galley({ second: 'BravoX', ...changes }) }],
    domBlocks: [dom], report: context.report ?? report, geometry: context.geometry ?? geometry, edit,
    baseSnapshot: context.base ?? base, paintContext: context.paintContext ?? paintContext,
    acceptedAt: context.acceptedAt, proofStartedAt: context.proofStartedAt,
    diagnostics: context.diagnostics ?? null,
  });
  const ok = plan();
  assert.equal(ok?.visualCut, false, 'the byte-identical mixed frame keeps the exact path');
  const acceptedAt = performance.now() - 900;
  const proofStartedAt = performance.now();
  const slowResidentPlan = plan({}, 0, { acceptedAt, proofStartedAt });
  assert.equal(slowResidentPlan.proofDeadline, proofStartedAt + 700,
    'proof owns its bounded window after resident typesetting is ready');
  assert.equal(slowResidentPlan.publishDeadline, proofStartedAt + 850,
    'publication remains bounded from proof readiness');
  assert.deepEqual(ok?.changedLines, [2], 'only the edited prose line is repainted');
  const restoredEdit = singlePlainTextDelta(`${text}X`, text);
  const restored = planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, fidelity: fidelity(), galley: galley() }],
    domBlocks: [dom], geometry, edit: restoredEdit, paintContext,
    report: {
      ...report,
      srcRev: 7,
      patches: [{ type: 'replace-page', page: 12, displayList: { commands: [
        { op: 'glyphs', src: 'mixed', line: 2, x: 72, y: 300, w: 50,
          gh: 8, gd: 2, size: 10, text: 'Bravo' },
      ] } }],
    },
    lineage: {
      blockId: ok.blockId, baseGeneration: ok.baseGeneration, baseRev: ok.baseRev,
      lastSrcRev: ok.srcRev, baseSnapshot: base, changedLines: ok.changedLines,
    },
  });
  assert.deepEqual(restored?.changedLines, [2],
    'returning exactly to the base repaints the previous delta line');
  const nextEdit = singlePlainTextDelta(text, `${text}Y`);
  const afterRestore = planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, end: text.length + 1, text: `${text}Y`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      fidelity: fidelity(), galley: galley({ second: 'BravoY' }) }],
    domBlocks: [dom], geometry, edit: nextEdit, paintContext,
    report: {
      ...report,
      srcRev: 8,
      patches: [{ type: 'replace-page', page: 12, displayList: { commands: [
        { op: 'glyphs', src: 'mixed', line: 2, x: 72, y: 300, w: 60,
          gh: 8, gd: 2, size: 10, text: 'BravoY' },
      ] } }],
    },
    lineage: {
      blockId: restored.blockId, baseGeneration: restored.baseGeneration,
      baseRev: restored.baseRev, lastSrcRev: restored.srcRev,
      baseSnapshot: base, changedLines: restored.changedLines,
    },
  });
  assert.deepEqual(afterRestore?.changedLines, [2],
    'the edit after a full restoration continues from the immutable base');
  // with graphics in the block its exact chunk owns every line, so the page
  // carries only the line's source hit box; the safe runs paint from there
  const hitOnly = planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, end: text.length + 1, text: `${text}X`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      fidelity: fidelity(), galley: galley({ second: 'BravoX' }) }],
    domBlocks: [dom], geometry, edit, baseSnapshot: base,
    report: { ...report, patches: [{ type: 'replace-page', page: 12, displayList: { commands: [
      { op: 'pending-exact', src: 'mixed', x: 72, y: 292, w: 400, h: 10 },
      { op: 'sourcebox', src: 'mixed', line: 2, x: 72, y: 292, w: 60, h: 10, ink: 1 },
    ] } }] },
    paintContext,
  });
  assert.deepEqual(hitOnly?.linePlans?.[0]?.commands.map((command) =>
    [command.op, command.fam, command.text, command.x, command.y]), [['glyphs', 'f-body', 'BravoX', 72, 300]]);
  assert.deepEqual(ok.baseLineWitnesses.map((line) => line.index), [1, 2],
    'the proof matches every prose line and no opaque box');
  assert.equal(plan({ frame: 'Framed!' }), null, 'an opaque box that changed fails closed');
  assert.equal(plan({ toc: 'Heading!' }), null, 'a changed side effect fails closed');
  assert.equal(plan({ h: 9 }), null, 'a metric change without a matching block-height delta fails closed');
  assert.equal(plan({}, 1), null, 'an edited line that needs exact paint fails closed');
  assert.equal(plan({ active: ':' }), null, 'an active character can run a macro: not plain paint');
  // SyncTeX tags a prose line with its paragraph's closing line, so the
  // proof cannot tell prose from framed text by source line: framed text
  // that paints a prose line's glyphs could stand in for it
  const framedBase = captureCanonicalAnchorBase({ blocks: [{ ...oldBlock, galley: galley({ frame: 'Framed Alpha' }) }],
    domBlocks: [dom], edit, certificate });
  assert.equal(typeof framedBase?.frame, 'string');
  assert.equal(planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, end: text.length + 1, text: `${text}X`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      fidelity: fidelity(), galley: galley({ second: 'BravoX', frame: 'Framed Alpha' }) }],
    domBlocks: [dom], report, geometry, edit, baseSnapshot: framedBase, paintContext,
  }), null, 'framed text that paints a prose line fails closed');
  assert.equal(plan({}, 0, { geometry: { textheight: 680 } }), null, 'no callback report: fail closed');
  assert.equal(plan({}, 0, { geometry: { textheight: 680, paintCallbacks: { ...known, pre_shipout_filter: ['mystery.paint'] } } }),
    null, 'an unknown shipout filter may add paint the resident never saw');
  assert.equal(plan({}, 0, { paintContext: { fonts: new Map([['body', { tier: 'twin', family: 'f-body' }]]) } }), null,
    'framed text in a substituted font is not comparable with canonical ToUnicode text');
  assert.equal(plan({ frame: 'Framed\uE001' }, 0, { base: captureCanonicalAnchorBase({
    blocks: [{ ...oldBlock, galley: galley({ frame: 'Framed\uE001' }) }], domBlocks: [dom], edit, certificate }) }),
  null, 'framed PUA text is not comparable');
  assert.equal(plan({ ca: true }, 0, { base: captureCanonicalAnchorBase({
    blocks: [{ ...oldBlock, galley: galley({ ca: true }) }], domBlocks: [dom], edit, certificate }) }),
  null, 'luacolor colors this line at shipout: its resident runs do not show the color');
  assert.equal(captureCanonicalAnchorBase({ blocks: [{ ...oldBlock, rescued: true }], domBlocks: [dom], edit, certificate }),
    null, 'a rescued galley carries no paint fingerprints');
  assert.equal(captureCanonicalAnchorBase({ blocks: [{ ...oldBlock, galley: { ...galley(), trail: undefined } }],
    domBlocks: [dom], edit, certificate }), null, 'no state trail, no proof about the code after the edit');

  // The trail samples TeX's state at every build_page: a later macro that
  // reads what the edit changed can emit a literal the harvest cannot read.
  const trailOnly = plan({ trail: 'other' });
  assert.equal(trailOnly?.visualCut, true,
    'a changed final trail uses the explicitly non-authoritative old-layout path');
  const descenderDelta = 1.006236;
  const descenderReport = {
    ...report,
    patches: [{ ...report.patches[0], displayList: { commands: [
      { ...report.patches[0].displayList.commands[0], gd: 2 + descenderDelta },
    ] } }],
  };
  const visual = plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
    trailMarks: [baseTrailMarks[0], 'd'.repeat(32), 'e'.repeat(32)],
  }, 0, { report: descenderReport });
  assert.equal(visual?.visualCut, true, 'one descender metric delta admits a VisualCut');
  assert.deepEqual(visual?.changedLines, [2]);
  assert.equal(visual?.public.presentation, 'visual-cut');
  assert.equal(visual?.public.authoritative, false);

  const compensationMarks = ['1'.repeat(32), '2'.repeat(32), '3'.repeat(32),
    '4'.repeat(32), '5'.repeat(32)];
  const compensatedGalley = ({
    second = 'Bravo',
    d = 2,
    lineHeight = 8,
    baselineAmount = 15,
    baselineSubtype = 2,
    baselineStretch,
    leadingAmount = 4,
    nextHeight = 0,
    nextRuns = [],
    nextExtra = {},
    skeletonGlueExtra = {},
    swapBreak = false,
    extraGlue = false,
    trail = 'trail',
  } = {}) => {
    const middle = swapBreak
      ? [{ k: 'pen', v: 10000 }, { k: 'eject', v: -10000 }]
      : [{ k: 'eject', v: -10000 }, { k: 'pen', v: 10000 }];
    const items = [opaque('Heading'), { k: 'glue', a: leadingAmount }, prose('Alpha'),
      { k: 'glue', a: 3 }, prose(second, lineHeight, false, d),
      { k: 'glue', sub: 0, a: 0, st: 1, sto: 2, ...skeletonGlueExtra }, ...middle];
    if (extraGlue) items.push({ k: 'glue', sub: 0, a: 0 });
    items.push({ k: 'glue', sub: baselineSubtype, a: baselineAmount,
      ...(baselineStretch == null ? {} : { st: baselineStretch }) },
    { k: 'box', h: nextHeight, d: 0, w: 0, runs: nextRuns, ...nextExtra });
    return {
      gfx: true,
      w: 400,
      h: 120,
      closure: 'native',
      items,
      epochs: extraGlue
        ? [1, 2, 2, 2, 2, 3, 4, 3, 4, 5, 5]
        : [1, 2, 2, 2, 2, 3, 4, 3, 5, 5],
      trail,
      trailMarks: compensationMarks,
      floats: [], events: [], labels: [], refs: [], toclines: [],
    };
  };
  const compensatedFidelity = {
    level: 'exact-preview-required',
    itemFlags: [1, 0, 0, 0, 0, 0, 0, 0, 0, 1],
  };
  const compensatedBaseBlock = {
    ...oldBlock,
    galley: compensatedGalley(),
    fidelity: compensatedFidelity,
  };
  const compensatedBase = captureCanonicalAnchorBase({
    blocks: [compensatedBaseBlock], domBlocks: [dom], edit, certificate,
  });
  const compensatedPlan = (changes = {}, context = {}) => planTerminalCanonicalAnchor({
    blocks: [{ ...compensatedBaseBlock, end: text.length + 1, text: `${text}X`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      galley: compensatedGalley({ second: 'BravoX', d: 2 + descenderDelta,
        baselineAmount: 15 - descenderDelta, trail: 'other', ...changes }) }],
    domBlocks: [dom], report: context.report ?? descenderReport, geometry, edit,
    baseSnapshot: compensatedBase, paintContext,
  });
  const compensated = compensatedPlan();
  assert.equal(compensated?.visualCut, true,
    'a single baselineskip exactly compensating the changed depth admits the old-layout cut');
  assert.deepEqual(compensated?.changedLines, [2]);
  assert.equal(compensatedPlan({ leadingAmount: 4.25 }), null,
    'an unrelated glue change stays outside the compensation');
  assert.equal(compensatedPlan({ baselineStretch: 1 }), null,
    'changed baselineskip stretch stays outside the compensation');
  assert.equal(compensatedPlan({ baselineSubtype: 3 }), null,
    'a non-baselineskip subtype cannot compensate line depth');
  assert.equal(compensatedPlan({ nextHeight: 1 }), null,
    'the box following the baselineskip must remain the same empty box');
  assert.equal(compensatedPlan({ nextRuns: [{ text: 'paint' }] }), null,
    'the clearpage sentinel box must not contain paint runs');
  assert.equal(compensatedPlan({ nextExtra: { fx: true } }), null,
    'the clearpage sentinel box has an exact paint-empty shape');
  assert.equal(compensatedPlan({ skeletonGlueExtra: { unknown: 1 } }), null,
    'the zero-natural clearpage glue accepts only harvested glue fields');
  assert.equal(compensatedPlan({ swapBreak: true }), null,
    'the bounded clearpage item order is exact');
  assert.equal(compensatedPlan({ lineHeight: 9 }), null,
    'the compensation covers depth only');
  assert.equal(compensatedPlan({ extraGlue: true }), null,
    'a second intervening glue is not admitted');
  assert.equal(compensatedPlan({ baselineAmount: 15 - descenderDelta + 0.25 }), null,
    'the baselineskip amount must exactly negate the depth delta');
  assert.equal(compensatedPlan({ d: 2, baselineAmount: 15, trail: 'trail' }, { report })?.visualCut, false,
    'a byte-identical exact mixed frame continues to use the exact path');
  assert.equal(plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
    trailMarks: ['f'.repeat(32), 'd'.repeat(32), 'e'.repeat(32)],
  }), null, 'a state change before the edited contribution fails closed');
  assert.equal(plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
    trailMarks: undefined,
  }, 0, { base: { ...base, trailMarks: null } }), null,
  'missing per-epoch marks fail closed');
  assert.equal(plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
    trailMarks: ['bad', 'd'.repeat(32), 'e'.repeat(32)],
  }), null, 'malformed per-epoch marks fail closed');
  assert.equal(plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta + 0.25,
    trail: 'other',
  }), null, 'the aggregate height must equal the edited line metric delta');
  assert.equal(plan({
    alphaH: 9,
    d: 2 + descenderDelta,
    height: 121 + descenderDelta,
    trail: 'other',
  }), null, 'another plain line metric cannot change');
  assert.equal(plan({
    alpha: 'AlphaX',
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
  }), null, 'two changed plain signatures cannot share one cut');
  assert.equal(plan({
    d: 2 + descenderDelta,
    height: 120 + descenderDelta,
    trail: 'other',
    epochs: [1, 2, 2, 2, 3, 3, 3],
  }), null, 'a contribution epoch change fails closed');
  // Inside the edited paragraph no sample sees horizontal-mode state, so its
  // contribution may carry only paint the harvest reads.
  const fxBase = (changes) => captureCanonicalAnchorBase({ blocks: [{ ...oldBlock, galley: galley(changes) }],
    domBlocks: [dom], edit, certificate });
  assert.equal(plan({ alphaFx: 'f00d' }, 0, { base: fxBase({ alphaFx: 'f00d' }) }), null,
    'a paint whatsit in the edited paragraph fails closed');
  assert.deepEqual(plan({ frameFx: 'f00d' }, 0, { base: fxBase({ frameFx: 'f00d' }) })?.changedLines, [2],
    'an unchanged frame after the paragraph keeps its unreadable literal: the trail proves its inputs');

  // Paint callbacks are known by exact name and description, and include any
  // registered after the preamble, in any block of the document.
  assert.equal(plan({}, 0, { geometry: { textheight: 680, paintCallbacks: { ...known,
    hpack_filter: [...known.hpack_filter, 'ltj.mystery'] } } }), null, 'a name prefix is not a known callback');
  assert.equal(plan({ paintLate: { pre_shipout_filter: ['late.paint'] } }), null,
    'a filter the document registered after the preamble fails closed');
  assert.deepEqual(plan({ paintLate: { vpack_filter: ['add underlines to list'] } })?.changedLines, [2],
    'a late registration of a known filter is still known');
  const withNeighbour = (neighbour) => planTerminalCanonicalAnchor({
    blocks: [{ ...oldBlock, end: text.length + 1, text: `${text}X`,
      editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length + 1 }],
      fidelity: fidelity(), galley: galley({ second: 'BravoX' }) }, neighbour],
    domBlocks: [dom], report, geometry, edit, baseSnapshot: base, paintContext,
  });
  assert.deepEqual(withNeighbour({ id: 'later', galley: { items: [] } })?.changedLines, [2]);
  assert.equal(withNeighbour({ id: 'later', galley: { items: [], paintLate: { pre_shipout_filter: ['late.paint'] } } }),
    null, 'a later block on the same page may register a shipout filter');
  assert.equal(withNeighbour({ id: 'later' }), null, 'a block the resident has not typeset: registrations unknown');

  // A refusal leaves the preview on the canonical build; its reason is the
  // only trace of which check it was.
  const refusal = (changes = {}, flags = 0, context = {}) => {
    const diagnostics = {};
    assert.equal(plan(changes, flags, { ...context, diagnostics }), null);
    return diagnostics;
  };
  const changedFrame = refusal({ frame: 'Framed!' });
  assert.equal(changedFrame.reason, 'mixed-frame-changed');
  assert.equal(changedFrame.visualCutRefusal, 'frame');
  assert.deepEqual(changedFrame.mixedFrameDifference, {
    changedFieldCount: 2,
    changedFieldPaths: ['items[6].runs[0].t', 'items[6].runs[1].t'],
    unexaminedFieldPath: null,
    serializationOnly: false,
    truncated: false,
  });
  const trailDiagnostics = {};
  assert.equal(plan({ trail: 'other' }, 0, { diagnostics: trailDiagnostics })?.visualCut, true);
  assert.deepEqual(trailDiagnostics.mixedFrameDifference, {
    changedFieldCount: 1,
    changedFieldPaths: ['trail'],
    unexaminedFieldPath: null,
    serializationOnly: false,
    truncated: false,
  });
  assert.equal(refusal({ active: ':' }).reason, 'mixed-active-chars',
    'an unavailable current frame retains its specific refusal reason');
  assert.equal(refusal({}, 1).reason, 'mixed-line-flags');
  assert.equal(refusal({ alphaFx: 'f00d' }, 0, { base: fxBase({ alphaFx: 'f00d' }) }).reason,
    'edited-contribution-paint');
  assert.equal(refusal({ paintLate: { pre_shipout_filter: ['late.paint'] } }).reason, 'paint-callbacks');
  assert.equal(refusal({}, 0, { base: { ...base, blockId: 'other' } }).reason, 'base-mismatch');
  const captureRefusal = {};
  assert.equal(captureCanonicalAnchorBase({ blocks: [{ ...oldBlock, galley: galley({ active: ':' }) }],
    domBlocks: [dom], edit, certificate, diagnostics: captureRefusal }), null);
  assert.equal(captureRefusal.reason, 'mixed-active-chars');

  const pageGeometry = { oddsidemargin: 0, textwidth: 450, topmargin: 0, headheight: 12, headsep: 18,
    textheight: 680 };
  const line = (y) => ({ page: 12, y, box: { left: 72, top: y - 8, right: 472, bottom: y + 2 } });
  const restoredPatch = buildTerminalCanonicalPatch({ ...restored, geometry: pageGeometry },
    [{ lineIndex: 0, candidate: line(150) }, { lineIndex: 1, candidate: line(163) }]);
  assert.deepEqual(restoredPatch?.commands?.filter((command) => command.op === 'glyphs')
    .map((command) => command.text), ['Bravo'],
  'base restoration uses the ordinary certified repaint transaction');
  const patch = buildTerminalCanonicalPatch({ ...ok, geometry: pageGeometry },
    [{ lineIndex: 0, candidate: line(150) }, { lineIndex: 1, candidate: line(163) }]);
  assert.deepEqual(patch?.pages?.map((page) => page.page), [12]);
  assert.equal(patch.pages[0].commands[0].y, 163,
    'positional matches map back to the witness box ordinal, not the first prose line');
  const visualPatch = buildTerminalCanonicalPatch({ ...visual, geometry: pageGeometry },
    [{ lineIndex: 0, candidate: line(150) }, { lineIndex: 1, candidate: line(163) }]);
  assert.equal(visualPatch?.visualCut, true);
  assert.equal(visualPatch?.authoritative, false);
  assert.equal(visualPatch?.pages?.[0]?.baseMasks?.length, 1);
  assert.ok(visualPatch.pages[0].masks[0].bottom > visualPatch.pages[0].baseMasks[0].bottom,
    'the descender adds a raster-checked ring below the ordinary mask');
  const slowResidentPatch = buildTerminalCanonicalPatch(
    { ...slowResidentPlan, geometry: pageGeometry },
    [{ lineIndex: 0, candidate: line(150) }, { lineIndex: 1, candidate: line(163) }]
  );
  assert.equal(slowResidentPatch.publishWithinMs, slowResidentPlan.publishDeadline - acceptedAt,
    'the renderer deadline includes resident typesetting plus the bounded proof/paint window');
});

test('terminal prose without a frozen canonical line proof fails closed', () => {
  const block = {
    id: 'b-tail',
    text: 'plain terminal prose\n',
    fidelity: { level: 'safe-glyph' },
    needsRender: false,
  };
  const report = {
    mode: 'structured',
    srcRev: 8,
    canonical: { id: 4, rev: 7, pageCount: 43 },
    stats: { pageCount: 6 },
    dirtySourceNodes: ['src-b-tail'],
    patches: [{
      type: 'replace-page',
      page: 6,
      displayList: {
        page: 6,
        commands: [{
          op: 'glyphs', src: 'b-tail', x: 72, y: 700, w: 90,
          gh: 8, gd: 2, size: 10, text: 'plain terminal prose',
        }],
      },
    }],
  };
  const geometry = {
    oddsidemargin: 0,
    textwidth: 450,
    topmargin: 0,
    headheight: 12,
    headsep: 18,
    textheight: 680,
  };
  const plan = planTerminalCanonicalAnchor({
    blocks: [block],
    domBlocks: [{
      id: block.id,
      source: {
        file: 'main.tex',
        start: { line: 622, column: 1 },
        end: { line: 623, column: 1 },
      },
    }],
    report,
    geometry,
  });
  assert.equal(plan, null, 'page-number guesses cannot replace a frozen paint/line certificate');
});

test('canonical anchoring fails closed for wrapped or command-bearing prose', () => {
  const base = {
    mode: 'structured',
    srcRev: 3,
    canonical: { id: 2, rev: 2, pageCount: 20 },
    stats: { pageCount: 4 },
    dirtySourceNodes: ['src-b1'],
    patches: [{
      type: 'replace-page',
      page: 4,
      displayList: { commands: [
        { op: 'glyphs', src: 'b1', x: 72, y: 600, w: 20, gh: 8, gd: 2, text: 'a' },
        { op: 'glyphs', src: 'b1', x: 72, y: 612, w: 20, gh: 8, gd: 2, text: 'b' },
      ] },
    }],
  };
  const domBlocks = [{ id: 'b1', source: { file: 'main.tex', start: { line: 10, column: 1 } } }];
  const geometry = { textheight: 700 };
  assert.equal(planTerminalCanonicalAnchor({
    blocks: [{ id: 'b1', text: 'plain', fidelity: { level: 'safe-glyph' } }],
    domBlocks,
    report: base,
    geometry,
  }), null);
  assert.equal(planTerminalCanonicalAnchor({
    blocks: [{ id: 'b1', text: 'unsafe \\command', fidelity: { level: 'safe-glyph' } }],
    domBlocks,
    report: {
      ...base,
      patches: [{
        ...base.patches[0],
        displayList: { commands: [
          { op: 'glyphs', src: 'b1', x: 72, y: 600, w: 40, gh: 8, gd: 2, text: 'unsafe' },
        ] },
      }],
    },
    geometry,
  }), null);
  assert.deepEqual(dirtyWithoutPatchFallback({
    dirtySourceNodes: ['src-b1'],
    patches: [],
  }), {
    kind: 'canonical-fallback',
    reason: 'dirty-source-without-structured-patch',
  });
});

test('canonical-anchor policy still requires a frozen pre-edit line certificate', () => {
  const block = {
    id: 'b-middle',
    text: 'ordinary internal prose',
    fidelity: { level: 'safe-glyph' },
    needsRender: false,
    galley: { items: [], floats: [], events: [], labels: [], refs: [], toclines: [] },
  };
  const report = {
    mode: 'structured',
    previewPolicy: 'canonical-anchor',
    srcRev: 12,
    canonical: { id: 9, rev: 11, pageCount: 5 },
    stats: { pageCount: 5 },
    dirtySourceNodes: ['src-b-middle'],
    patches: [{
      type: 'replace-page',
      page: 1,
      displayList: {
        page: 1,
        commands: [{
          op: 'glyphs', src: 'b-middle', x: 72, y: 120, w: 92,
          gh: 8, gd: 2, size: 10, text: 'ordinary internal prose',
        }],
      },
    }],
  };
  const geometry = {
    oddsidemargin: 0,
    textwidth: 450,
    columnwidth: 215,
    columnsep: 20,
    twocolumn: 1,
    topmargin: 0,
    headheight: 12,
    headsep: 18,
    textheight: 680,
  };
  const plan = planTerminalCanonicalAnchor({
    blocks: [{ id: 'before' }, block, { id: 'after' }],
    domBlocks: [{
      id: block.id,
      source: {
        file: 'main.tex',
        start: { line: 40, column: 1 },
        end: { line: 40, column: 24 },
      },
    }],
    report,
    geometry,
  });
  assert.equal(plan, null, 'column geometry alone is not a physical-address proof');
});

test('a replacement checkpoint retires the preserved peer at that boundary', () => {
  const sent = [];
  const oldPeer = { pid: 41, send: (message) => sent.push(message) };
  const newPeer = { pid: 42, send() {} };
  const engine = {
    checkpoints: new Map([[3, oldPeer]]),
    dyingPids: new Set(),
    waiters: new Map([['ckpt:3', {}]]),
    _fulfill() {},
  };

  handlePeerMessage(engine, newPeer, { kind: 'CKPT', idx: 3 });

  assert.deepEqual(sent, ['DIE\n']);
  assert.equal(engine.checkpoints.get(3), newPeer);
  assert.deepEqual([...engine.dyingPids], [41]);
});

test('capture scope includes display math but excludes inline/commented math', () => {
  assert.equal(mayCaptureDisplayMath({ text: '\\[x^2\\]' }), true);
  assert.equal(mayCaptureDisplayMath({ text: '\\begin{align*}x&=1\\end{align*}' }), true);
  assert.equal(mayCaptureDisplayMath({ text: 'inline $x$ only' }), false);
  assert.equal(mayCaptureDisplayMath({ text: '% \\[commented display\\]\nplain' }), false);
  assert.equal(
    mayCaptureDisplayMath({ text: '\\begin{tcolorbox}\\[x\\]\\end{tcolorbox}' }),
    false,
    'page-context boxes stay on the established render/rescue paths'
  );
});

test('capture miss rejects only the render attempt with a fallback marker', () => {
  let rejected = null;
  const engine = {
    _reject(key, err) {
      rejected = { key, err };
    },
  };
  handlePeerMessage(engine, {}, { kind: 'CAPTUREMISS', id: 'b7' });
  assert.equal(rejected?.key, 'render:b7');
  assert.equal(rejected?.err?.tdomCaptureMiss, true);
});

test('a new edit preempts active resident renders but retains latest-wins backlog', () => {
  const rejected = [];
  const engine = {
    renderWant: new Map([['old-block', true]]),
    renderPids: new Map([['rr@1', 0], ['iso@cache', 0]]),
    cancelledRenderIds: new Set(),
    _reject(key, err) { rejected.push({ key, err }); },
  };
  preemptResidentRenders(engine);
  assert.deepEqual([...engine.renderWant.keys()], ['old-block']);
  assert.equal(engine.renderPids.has('rr@1'), false);
  assert.equal(engine.renderPids.has('iso@cache'), true);
  assert.equal(engine.cancelledRenderIds.has('rr@1'), true);
  assert.equal(rejected[0]?.key, 'render:rr@1');
  assert.equal(rejected[0]?.err?.tdomSuperseded, true);
});

test('preview display list drops zero-area markers and preserves exact chunk ink', () => {
  const page = {
    number: 1,
    draw: [
      {
        y: 10,
        u: {
          blockId: 'ja',
          li: 0,
          h: 8,
          d: 2,
          ln: {
            boxH: 8,
            runs: [
              { rule: true, x: 10, dy: -8, w: 0, h: 10 },
              { rule: true, x: 20, dy: -0.4, w: 5, h: 0.4 },
            ],
          },
        },
      },
      {
        y: 30,
        u: {
          blockId: 'math',
          li: 0,
          h: 8,
          d: 2,
          ln: {
            boxH: 8,
            runs: [],
            editRuns: [{ t: 'x', x: 10, w: 5, f: 1 }],
            gfxChunk: { blockId: 'math', yOff: 6, w: 100, stale: 1 },
          },
        },
      },
    ],
  };
  const dl = buildDisplayList(page, {
    geometry: {
      oddsidemargin: 0,
      topmargin: 0,
      headheight: 0,
      headsep: 0,
      textwidth: 100,
      textheight: 200,
      footskip: 30,
    },
    chunks: new Map([['math', { hBp: 20, v: 1 }]]),
    hf: new Map(),
    hfSig: '',
    fonts: new Map([[1, { mth: 1 }]]),
    twinMetrics: {},
  });

  const rules = dl.commands.filter((command) => command.op === 'rule');
  assert.deepEqual(rules.map(({ w, h }) => ({ w, h })), [{ w: 5, h: 0.4 }]);

  const chunk = dl.commands.find((command) => command.op === 'chunk');
  assert.deepEqual(
    { x: chunk.x, y: chunk.y, h: chunk.h, sy: chunk.sy, ch: chunk.ch, line: chunk.line },
    { x: 72, y: 92, h: 14, sy: 4, ch: 20, line: 0 },
    'the SVG owns paragraph indentation, while a bounded vertical bleed preserves math ink'
  );
  const mathHit = dl.commands.find((command) => command.op === 'sourcebox' && command.src === 'math');
  assert.equal(mathHit?.math, 1, 'stale exact display math exposes its live TeX geometry');
  assert.equal(mathHit?.stale, 1, 'the client can retain clean stale pixels while the mini-compile runs');
});

test('fresh partial-exact pixels replace only contiguous math lines', () => {
  const line = (text) => ({
    k: 'box',
    h: 10,
    d: 2,
    w: 100,
    runs: [{ f: 1, t: text, x: 0, dy: 0, s: 10 }],
  });
  const block = {
    id: 'mixed',
    galleyHash: 'fresh-galley',
    galley: {
      w: 100,
      items: [line('before'), line('\uE000S_1=S_2'), line('\uE000S_2=S_3'), line('after')],
      floats: [],
    },
    fidelity: {
      blockExact: false,
      canonicalOnly: false,
      exactLines: 2,
      itemFlags: [0, 3, 3, 0],
      floats: new Map(),
      ins: new Map(),
    },
  };
  const chunks = new Map([['mixed', {
    forGalley: 'fresh-galley',
    wBp: 100,
    hBp: 48,
    v: 1,
  }]]);
  const boxes = buildStream(block, chunks)
    .filter((entry) => entry.t === 'box')
    .map((entry) => entry.u);
  const dl = buildDisplayList({
    number: 1,
    draw: boxes.map((u, index) => ({ y: 10 + index * 12, u })),
  }, {
    geometry: {
      oddsidemargin: 0,
      topmargin: 0,
      headheight: 0,
      headsep: 0,
      textwidth: 100,
      textheight: 200,
      footskip: 30,
    },
    chunks,
    hf: new Map(),
    hfSig: '',
    fonts: new Map(),
    twinMetrics: {},
  });
  const exact = dl.commands.filter((command) => command.op === 'chunk');

  assert.equal(boxes[0].ln.gfxChunk, null, 'safe prose before math stays as live glyphs');
  assert.equal(boxes[0].ln.runs[0].t, 'before');
  assert.equal(boxes[1].ln.gfxChunk?.blockId, 'mixed');
  assert.equal(boxes[2].ln.gfxChunk?.blockId, 'mixed');
  assert.equal(boxes[3].ln.gfxChunk, null, 'safe prose after math stays as live glyphs');
  assert.equal(boxes[3].ln.runs[0].t, 'after');
  assert.deepEqual(
    exact.map(({ sy, h, ch }) => ({ sy, h, ch })),
    [{ sy: 10, h: 28, ch: 48 }],
    'adjacent exact lines merge into one mini-compile window with only outer bleed'
  );
});

let eng;
let openReport;
function sharedTest(name, options, body) {
  test(name, options, async (context) => {
    if (!eng) {
      rmSync(WORK, { recursive: true, force: true });
      rmSync(WORK2, { recursive: true, force: true });
      eng = new CheckpointEngine({ workDir: WORK });
      openReport = await eng.open(makeDoc());
      await drain(eng);
    }
    await body(context);
  });
}

sharedTest('edit reports atomically carry newly registered texttt and textit faces', opts, async () => {
  assert.deepEqual(new Set(openReport.fonts), new Set(eng.getFontManifest()));
  const anchor = 'Opening alpha';
  const insert = '\\texttt{aaaa}\\textit{BBBB}';
  const start = eng.getSource().indexOf(anchor) + anchor.length;
  const before = new Set(eng.getFontManifest());
  const report = await eng.edit(start, start, insert);
  const commands = report.patches.flatMap((patch) => patch.displayList?.commands ?? []);
  const mono = commands.find((command) => command.op === 'glyphs' && command.text.includes('aaaa'));
  const italic = commands.find((command) => command.op === 'glyphs' && command.text.includes('BBBB'));
  assert.ok(mono?.fam && italic?.fam, 'both style runs stay in the structured text layer');
  assert.notEqual(mono.fam, italic.fam, 'typewriter and italic use distinct TeX faces');
  assert.ok(report.fonts.includes(mono.fam));
  assert.ok(report.fonts.includes(italic.fam));
  assert.ok(report.fonts.some((family) => !before.has(family)), 'the same edit reports its new face');
  await eng.edit(start, start + insert.length, '');
});
after(async () => {
  if (eng) await eng.close();
});

sharedTest('display-math exact render reuses the foreground JOB node list', opts, async () => {
  await eng.renderTask.catch(() => {});
  const beforeHits = eng.renderStats.captureHits;
  const at = eng.getSource().indexOf('a^2');
  assert.ok(at >= 0, 'equation source found');
  await eng.edit(at + 3, at + 3, '+1');
  await eng.renderTask;

  const equation = eng.blocks.find((b) => b.text.includes('a^2+1'));
  assert.ok(equation?.needsRender, 'edited equation requires exact pixels');
  assert.ok(
    eng.renderStats.captureHits > beforeHits,
    `capture path served the edit (${JSON.stringify(eng.renderStats)})`
  );
  assert.equal(equation.galley?.capture, undefined, 'retained list released after shipout');
  assert.equal(
    eng.chunks.get(equation.id)?.forGalley,
    equation.galleyHash,
    'the capture produced the current galley chunk'
  );

  const undo = eng.getSource().indexOf('a^2+1');
  await eng.edit(undo + 3, undo + 5, '');
  await eng.renderTask;
  await drain(eng);
});

sharedTest('mixed prose and display math reaches fresh exact pixels without canonical compile', opts, async (context) => {
  await eng.renderTask.catch(() => {});
  const beforeHits = eng.renderStats.captureHits;
  const source = eng.getSource();
  const at = source.indexOf('h(x)=x^3-2x');
  assert.ok(at >= 0, 'mixed equation source found');
  const two = at + 'h(x)=x^3-'.length;
  // An older baseline may finish during this edit. Withhold the new
  // background job so only the captured nodes can supply the edited pixels.
  const schedule = context.mock.method(eng.canonical, 'schedule', () => {});
  await eng.edit(two, two + 1, '');
  await Promise.race([
    eng.renderTask,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('mixed display exact render timeout')), 5_000)
    ),
  ]);

  const mixed = eng.blocks.find((b) => b.text.includes('h(x)=x^3-x'));
  assert.ok(mixed?.needsRender, 'mixed prose/math block requires exact pixels');
  assert.ok(
    eng.renderStats.captureHits > beforeHits,
    `capture path served the mixed edit (${JSON.stringify(eng.renderStats)})`
  );
  assert.equal(eng.chunks.get(mixed.id)?.forGalley, mixed.galleyHash);
  assert.ok((eng.canonical.last?.rev ?? -1) < eng.srcRev,
    'exact pixels landed before the edited revision had a canonical result');
  schedule.mock.restore();

  const undo = eng.getSource().indexOf('h(x)=x^3-x') + 'h(x)=x^3-'.length;
  await eng.edit(undo, undo, '2');
  await eng.renderTask;
  await drain(eng);
});

sharedTest('steady-state keystrokes stay fork-once (edit-locus pin)', opts, async () => {
  const src = () => eng.getSource();
  let worstBlocks = 0;
  let worstWall = 0;
  for (let k = 0; k < 6; k++) {
    const cur = k % 2 === 0 ? 'MIDWORD' : 'MIDWORX';
    const next = k % 2 === 0 ? 'MIDWORX' : 'MIDWORD';
    const p = src().indexOf(cur);
    assert.ok(p >= 0, `token ${cur} present`);
    const t0 = performance.now();
    const r = await eng.edit(p, p + cur.length, next);
    worstWall = Math.max(worstWall, performance.now() - t0);
    worstBlocks = Math.max(worstBlocks, r.stats.blocksTypeset);
    // A plain word edit queues no chain work beyond the verification of the
    // block after it, which a prose keystroke leaves for after its answer
    // (plain-preview.js).
    assert.ok(r.stats.chainVerdict === 'clean' || r.stats.chainVerdict === 'verify',
      `a plain word edit must not queue chain work (got ${r.stats.chainVerdict})`);
    if (r.stats.chainVerdict === 'verify') {
      assert.equal(eng.pendingChain?.plainBlockId, eng.blocks.find((b) => b.text.includes(next))?.id,
        'only the neighbour verification is left');
    }
  }
  assert.ok(worstBlocks <= 4, `edited + verification only (got ${worstBlocks})`);
  assert.ok(worstWall < 1500, `steady-state keystroke took ${worstWall.toFixed(0)}ms`);
  await drain(eng);
  assert.equal(eng.pendingChain, null, 'the verification left behind finishes');
});

sharedTest('a tail edit right after a mid edit is NOT charged the distance', opts, async () => {
  if (process.env.TDOM_EXPECT_MAX_CHECKPOINTS !== undefined) {
    assert.equal(
      eng.maxCheckpoints,
      Number(process.env.TDOM_EXPECT_MAX_CHECKPOINTS),
      'the bounded regression must exercise its declared checkpoint budget'
    );
  }
  const src = eng.getSource();
  const mid = src.indexOf('MIDWORD');
  assert.ok(mid >= 0);
  await eng.edit(mid, mid + 'MIDWORD'.length, 'MIDWORQ');
  const midBlock = eng.blocks.find((block) => block.text.includes('MIDWORQ'));
  // immediately — the old design would replay every block from mid to tail
  const tail = eng.getSource().indexOf('TAILWORD');
  assert.ok(tail >= 0);
  const tailBlock = eng.blocks.find((block) => block.text.includes('TAILWORD'));
  assert.equal(
    tailBlock?.fidelity?.level,
    'safe-glyph',
    'row spacing must not absorb tail prose into the align chunk'
  );
  const r = await eng.edit(tail, tail + 'TAILWORD'.length, 'TAILWORQ');
  assert.ok(
    r.stats.blocksTypeset <= 6,
    `tail edit must resume from its own checkpoint (typeset ${r.stats.blocksTypeset} blocks)`
  );
  // an edit in the LAST block hits end-of-document instead of a clean
  // verification block — that is convergence too, as long as nothing is
  // deferred
  // (the mid edit's own neighbour verification may still be waiting: a
  // prose keystroke leaves it for after its answer, plain-preview.js)
  const onlyMidVerification = eng.pendingChain?.plainBlockId === midBlock?.id;
  assert.ok(
    r.stats.chainVerdict === 'clean' ||
      (r.stats.chainVerdict === 'walked' && (!r.stats.chainPending || onlyMidVerification)),
    `no deferred work for a plain tail edit (got ${r.stats.chainVerdict}, pending ${JSON.stringify(r.stats.chainPending)})`
  );
  // revert both
  const t2 = eng.getSource().indexOf('TAILWORQ');
  await eng.edit(t2, t2 + 8, 'TAILWORD');
  const m2 = eng.getSource().indexOf('MIDWORQ');
  await eng.edit(m2, m2 + 7, 'MIDWORD');
  await drain(eng);
});

sharedTest('a null edit pair leaves the document identity untouched', opts, async () => {
  const before = signature(eng);
  const pos = eng.getSource().indexOf('Delta filler 3');
  await eng.edit(pos, pos, 'Z');
  await eng.edit(pos, pos + 1, '');
  await drain(eng);
  assert.deepEqual(signature(eng), before, 'insert+revert must be a no-op');
});

sharedTest('section insert: fast response, async renumbering to convergence', opts, async () => {
  const pos = eng.getSource().indexOf('\\section{Gamma}');
  const t0 = performance.now();
  const r = await eng.edit(pos, pos, '\\section{Inserted}\\label{sec:ins}\n\n' + para('Inserted body') + '\n\n');
  const wall = performance.now() - t0;
  assert.ok(r.stats.blocksTypeset <= 8, `bounded foreground (typeset ${r.stats.blocksTypeset})`);
  assert.ok(wall < 3000, `section insert response took ${wall.toFixed(0)}ms`);
  assert.ok(
    r.stats.chainVerdict === 'counters' || r.stats.chainVerdict === 'leak',
    `moving counters must defer chain work (got ${r.stats.chainVerdict})`
  );
  await drain(eng);
  const labels = eng.getDOM().labels;
  assert.equal(labels['sec:ins'], '3');
  assert.equal(labels['sec:gamma'], '4', 'later sections renumbered after convergence');
  assert.equal(labels['sec:eps'], '6');
});

sharedTest('definition edit: suffix rebuilt off the hot path', opts, async () => {
  const src = eng.getSource();
  const pos = src.indexOf('alpha-value');
  const t0 = performance.now();
  const r = await eng.edit(pos, pos + 'alpha-value'.length, 'beta-value');
  const wall = performance.now() - t0;
  assert.equal(r.stats.chainVerdict, 'leak', 'a \\newcommand edit forfeits the suffix');
  assert.ok(wall < 3000, `definition edit response took ${wall.toFixed(0)}ms`);
  await drain(eng);
  // the macro user block must now typeset the new expansion
  const user = eng.blocks.find((b) => /\\foo\{\}/.test(b.text));
  assert.ok(user?.galley, 'macro user block present');
  // join with '' — runs split at every kern, so words arrive in pieces
  let text = '';
  for (const it of user.galley.items ?? []) {
    for (const run of it.runs ?? []) text += run.t ?? '';
  }
  assert.match(text, /beta/, 'downstream block reflects the new definition');
});

sharedTest('idle engine holds no deferred work and a bounded process set', opts, async () => {
  await drain(eng);
  assert.equal(eng.pendingChain, null);
  assert.equal(eng.bgActive, false);
  assert.equal(eng.rescueQueue.size, 0);
  assert.ok(
    eng.checkpoints.size <= eng.maxCheckpoints + 16,
    `checkpoint processes bounded (${eng.checkpoints.size})`
  );
});

sharedTest('THE defining equation: incremental result equals a fresh engine', opts, async () => {
  await drain(eng);
  const finalSrc = eng.getSource();
  const incremental = { signature: signature(eng), pages: eng.pages.length,
    ids: eng.blocks.map(block => block.id) };
  await eng?.close();
  eng = null;
  const scratch = new CheckpointEngine({ workDir: WORK2 });
  try {
    await scratch.open(finalSrc);
    await drain(scratch);
    assert.equal(incremental.ids.length, scratch.blocks.length, 'same segmentation');
    const a = incremental.signature;
    const b = signature(scratch);
    const mismatches = [];
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) mismatches.push(`#${i} ${incremental.ids[i]}`);
    }
    assert.deepEqual(mismatches, [], 'every block identical to from-scratch');
    assert.equal(incremental.pages, scratch.pages.length, 'same page count');
  } finally {
    await scratch.close();
  }
});

// Broken-TeX freeze semantics (docs/10 §10.9). The breakage class that
// freezes is the one that KILLS the typesetting child (found by the fuzzer
// on seed 21: a broken color name inside a tikz node cascades into a pgf
// emergency stop — real LuaLaTeX produces no PDF at all for such a source).
// Milder breakage (an unclosed conditional…) recovers at the job boundary
// and never reaches this path.
const tikzDoc = (fill) =>
  [
    '\\documentclass{article}',
    '\\usepackage{tikz}',
    '\\definecolor{softgreen}{RGB}{200,240,200}',
    '\\begin{document}',
    '',
    '\\section{A}',
    '',
    para('Alpha one'),
    '',
    '\\begin{tikzpicture}',
    `\\node[draw,fill=${fill},minimum width=20mm] (a) {Node A};`,
    '\\end{tikzpicture}',
    '',
    para('Gamma three'),
    '',
    '\\end{document}',
    '',
  ].join('\n');

// The incremental path freezes the killed block at the last good galley AND
// the last good exit state, so pixels and downstream numbering stay exactly
// where they were — zero churn while the user is mid-edit — and the block
// heals on the next edit that fixes it.
test('broken block freezes at its last good galley, downstream untouched, heals on fix', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  try {
    await e.open(tikzDoc('softgreen'));
    await drain(e);
    const preSig = signature(e);
    const prePages = e.pages.length;
    const at = e.getSource().indexOf('fill=softgr') + 'fill=softgr'.length;
    await e.edit(at, at, 'XX'); // fill=softgrXXeen — undefined color, pgf dies
    await drain(e);
    const bi = e.blocks.findIndex((b) => b.text.includes('softgrXX'));
    assert.ok(bi > 0, 'broken block found');
    assert.ok(e.frozenBlockIds().includes(e.blocks[bi].id), 'block reported frozen');
    // the freeze is total stasis: same pixels, same exit state, no
    // downstream wave — the document identity is byte-identical
    assert.deepEqual(signature(e), preSig, 'signature unchanged under freeze');
    assert.equal(e.pages.length, prePages, 'pagination unchanged under freeze');
    // heal: fix the color — the engine reconverges to the exact
    // pre-breakage state and the frozen mark leaves with the new galley
    const cut = e.getSource().indexOf('softgrXX');
    await e.edit(cut + 'softgr'.length, cut + 'softgrXX'.length, '');
    await drain(e);
    assert.deepEqual(signature(e), preSig, 'healed back to the exact pre-edit state');
    assert.deepEqual(e.frozenBlockIds(), [], 'no frozen blocks after heal');
  } finally {
    await e.close();
  }
});

// The scratch side of the same coin: a fresh boot on a broken source has no
// last-good galley to freeze — the block renders empty and passes the entry
// state through. That exit is deliberately DIFFERENT from the incremental
// freeze above (which keeps pre-breakage counters): real LuaLaTeX produces
// no output at all for such a source, so there is no ground truth, and the
// incremental==scratch equation is scoped to compilable sources (the fuzzer
// skips and reverts when it sees tdomFrozen). This test pins the fresh-boot
// half: empty freeze, engine alive, state passthrough.
test('fresh boot on a broken source: empty freeze, engine alive', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const scratch = new CheckpointEngine({ workDir: WORK2 });
  try {
    await scratch.open(tikzDoc('softgrXXeen'));
    await drain(scratch);
    const bi = scratch.blocks.findIndex((b) => b.text.includes('softgrXX'));
    assert.ok(bi > 0, 'broken block found');
    const b = scratch.blocks[bi];
    assert.ok(scratch.frozenBlockIds().includes(b.id), 'block reported frozen');
    assert.equal(b.galley?.items?.length ?? 0, 0, 'frozen empty (no history to show)');
    assert.equal(b.stateVec, scratch.blocks[bi - 1].stateVec, 'exit = entry passthrough');
    assert.ok(scratch.pages.length > 0, 'document still paginates');
    // every other block is fully typeset — the failure is local
    assert.equal(scratch.blocks.filter((k) => !k.galley).length, 0, 'no galley holes elsewhere');
  } finally {
    await scratch.close();
  }
});

// A galley used to record only THAT a block draws (gfx), never WHAT: a
// changed literal inside an otherwise identical box was invisible to the
// mixed-block canonical-anchor frame.
test('each galley box fingerprints the paint whatsits it draws', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  const fingerprints = (marker) => e.blocks.find((b) => b.text.includes(marker))
    ?.galley?.items?.filter((item) => item.k === 'box').map((item) => item.fx ?? null);
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage{tikz}
\begin{document}
Plain prose line.

Drawn \tikz\draw (0,0) -- (1,0); here.
\end{document}
`);
    await drain(e);
    assert.deepEqual(fingerprints('Plain prose'), [null], 'plain prose draws nothing');
    const drawn = fingerprints('Drawn');
    assert.equal(drawn.length, 1);
    assert.match(drawn[0] ?? '', /^[0-9a-f]{32}$/);
    // LuaTeX exposes no payload for token-list literals, so the fingerprint
    // records each paint whatsit's kind and order; a second drawing counts
    const at = e.getSource().indexOf(' here.');
    await e.edit(at, at, String.raw` \tikz\fill (0,0) circle (1pt);`);
    await drain(e);
    assert.notEqual(fingerprints('Drawn')[0], drawn[0], 'more drawing is a different box');
  } finally {
    await e.close();
  }
});

// luacolor keeps colors in an attribute and writes them only at shipout:
// the resident runs of a colored line stay black, so canonical-anchor must
// know which lines carry a color other than black.
test('boxes whose glyphs luacolor colors at shipout are marked', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  const marks = (marker) => e.blocks.find((b) => b.text.includes(marker))
    ?.galley?.items?.filter((item) => item.k === 'box').map((item) => item.ca ?? 0);
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage{xcolor}
\usepackage{luacolor}
\begin{document}
\color{black}Black prose line.

{\color{red}Red prose line.}
\end{document}
`);
    await drain(e);
    assert.deepEqual(marks('Black prose'), [0], 'black is what the resident runs already paint');
    assert.deepEqual(marks('Red prose'), [1]);
    assert.ok(e.getGeometry().paintCallbacks?.pre_shipout_filter?.includes('luacolor.process'),
      'the resident reports the shipout filter that paints these colors');
  } finally {
    await e.close();
  }
});

// Without luacolor, \color is a color-stack whatsit. Before a paragraph it
// sits in vertical mode, where the harvest does not follow the stack: the
// red paragraph's runs stay black, and only the canonical fill color keeps
// canonical-anchor from repainting the edited line black.
test('a line the canonical page fills in a color its runs lack neither certifies nor anchors', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  const planEdit = async (marker) => {
    const at = e.getSource().indexOf(marker) + marker.length;
    const edit = { start: at, end: at, text: 'X' };
    const certificate = { id: 1, rev: e.srcRev, inputEpoch: 0, pdfHash: 'pdf', synctexHash: 'sync' };
    const baseSnapshot = captureCanonicalAnchorBase({ blocks: e.blocks, domBlocks: e.getDOM().blocks, edit, certificate });
    const report = await e.edit(at, at, 'X');
    const plan = planTerminalCanonicalAnchor({
      blocks: e.blocks, domBlocks: e.getDOM().blocks, geometry: e.getGeometry(), edit, baseSnapshot,
      report: { ...report, previewPolicy: 'canonical-anchor', canonical: { id: 1, rev: report.srcRev - 1, pageCount: 1 } },
      paintContext: { fonts: e.fonts, twinMetrics: e.twinMetrics },
    });
    await drain(e);
    assert.equal(plan?.baseLineWitnesses?.length, 1, `${marker}: one prose line to prove`);
    assert.deepEqual(plan.changedLines, [0]);
    return plan;
  };
  // The base line on its canonical page, as pdf.js reports it: every fill
  // is setFillRGBColor with a hex string (a vertical-mode \color{red} shows
  // as #ff0000 just before the paragraph's text).
  const certify = (plan, fill) => {
    const [witness] = plan.baseLineWitnesses;
    const { lineBoxLeft: left, baseline } = plan.linePlans[0];
    const glyphs = Array.from(witness.paintText);
    const OPS = { setFont: 1, showText: 2, setFillRGBColor: 3 };
    const paint = buildPdfPaintPage({
      pageNumber: 1,
      viewport: { transform: [1, 0, 0, -1, 0, 792], rotation: 0 },
      OPS,
      Util: { transform: (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
        m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
        m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]] },
      textContent: { items: [{ str: witness.paintText, dir: 'ltr', width: witness.contentWidth,
        height: witness.glyphSizes[0], transform: [witness.glyphSizes[0], 0, 0, witness.glyphSizes[0],
          left + witness.contentLeft, 792 - baseline] }] },
      operatorList: {
        fnArray: [OPS.setFillRGBColor, ...glyphs.flatMap(() => [OPS.setFont, OPS.showText])],
        argsArray: [[fill], ...glyphs.flatMap((unicode, index) => [['f', witness.glyphSizes[index]],
          [[{ unicode, isSpace: false, isInFont: true, accent: null }]]])],
      },
    });
    const candidate = { page: 1, x: left, y: baseline,
      box: { left, top: baseline - witness.height, right: left + witness.lineWidth, bottom: baseline + witness.depth } };
    return certifyCanonicalBlock({ witnesses: plan.baseLineWitnesses, candidates: [candidate], paintPages: [paint] });
  };
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage{xcolor}
\begin{document}
Black prose line.

\color{red}
Red prose line.
\end{document}
`);
    await drain(e);
    const black = await planEdit('Black prose line');
    assert.equal(buildTerminalCanonicalPatch(black, certify(black, '#000000'))?.status, 'ready',
      'a black line over black canonical paint anchors');
    assert.ok(certify(black, '#2c2e35'), "pdf.js's DeviceCMYK black is black too");

    const red = await planEdit('Red prose line');
    assert.ok(certify(red, '#000000'), 'text and geometry alone cannot tell the lines apart');
    assert.equal(certify(red, '#ff0000'), null, 'the canonical line is red: no proof, no black repaint');
    assert.deepEqual([...new Set(red.baseLineWitnesses[0].glyphColors)], ['#000000'],
      'the harvest does not see the color-stack push in vertical mode');
  } finally {
    await e.close();
  }
});

// LuaTeX exposes no payload for a pdf_literal TeX built, so a galley cannot
// show that a later, unedited macro wrote a different one. It can show the
// state that macro read: the trail samples it at every build_page.
test('the state trail records what later code can read after an edit', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  const galley = () => e.blocks.find((b) => b.text.includes('Stretchy'))?.galley;
  const frame = (g) => mixedGalleyFrame({ ...g, trail: null }, galleyMixedLineWitnesses(g));
  try {
    await e.open(String.raw`\documentclass{article}
\begin{document}
{\parfillskip=0pt plus 300pt Stretchy prose line.\par}
\hbox{\pdfextension literal{\the\badness\space w}}
\end{document}
`);
    await drain(e);
    const before = galley();
    assert.equal(typeof before?.trail, 'string');
    assert.equal(before.epochs?.length, before.items.length, 'every top-level item knows its build_page');
    const at = e.getSource().indexOf(' line.');
    await e.edit(at, at, 'X');
    await drain(e);
    const after = galley();
    assert.equal(frame(after), frame(before), 'the literal box looks the same to the harvest');
    assert.notEqual(after.trail, before.trail, 'but the badness it was built from changed');
  } finally {
    await e.close();
  }
});

// A package can register a paint filter from the document body, even
// through its own saved reference to add_to_callback, and drop it again
// within the block: GEO's preamble snapshot misses all of that.
test('paint callbacks registered after the preamble reach every later galley', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  const late = (marker) => e.blocks.find((b) => b.text.includes(marker))?.galley?.paintLate ?? null;
  try {
    await e.open(String.raw`\documentclass{article}
\directlua{tdomtest_add = luatexbase.add_to_callback}
\begin{document}
First prose.

\directlua{tdomtest_add('pre_shipout_filter', function() return true end, 'late.paint')
luatexbase.remove_from_callback('pre_shipout_filter', 'late.paint')}Second prose.

Third prose.
\end{document}
`);
    await drain(e);
    assert.equal(late('First'), null, "the resident's own trail hook is not document paint");
    assert.deepEqual(late('Second'), { pre_shipout_filter: ['late.paint'] }, 'added and removed inside one block');
    assert.deepEqual(late('Third'), { pre_shipout_filter: ['late.paint'] }, 'the lineage keeps it');
  } finally {
    await e.close();
  }
});

// The dormant absorb never ships, so every fire is a dead cycle, and LuaTeX
// ignores a tex.deadcycles assignment. Without TeX's own reset each
// \clearpage (two fires) counted toward \maxdeadcycles=200 across the fork
// lineage, and past ~100 pages every later eject died with "Output loop".
// A small \maxdeadcycles reproduces that within a few pages.
test('absorbed page ejects do not accumulate dead cycles along the lineage', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  try {
    const pages = Array.from({ length: 6 }, (_, i) => `Page ${i + 1}.\n\\clearpage`).join('\n\n');
    await e.open(`\\documentclass{article}\n\\begin{document}\n\\maxdeadcycles=5\n\n${pages}\n\\end{document}\n`);
    await drain(e);
    const pageBlocks = e.blocks.filter((b) => /^Page \d/.test(b.text));
    assert.equal(pageBlocks.length, 6);
    for (const b of pageBlocks) {
      assert.equal(b.closure?.native, true, `${b.text.split('\n')[0]} certifies natively`);
      assert.equal(b.galley?.tdomDeferred, undefined);
    }
    const at = e.getSource().indexOf('Page 6.') + 'Page 6'.length;
    await e.edit(at, at, ' again');
    await drain(e);
    const edited = e.blocks.find((b) => b.text.startsWith('Page 6 again.'));
    assert.equal(edited?.closure?.native, true, 'an edit deep in the lineage still certifies natively');
  } finally {
    await e.close();
  }
});

// Margin-bearing blocks (\marginpar / todonotes' \todo — the paper-draft
// review-mark workflow) must NOT demote the document: the block typesets
// in-chain for its body text, its fidelity is CANONICAL_ONLY (the canonical
// page supplies the margin pixels through the 'canon' display band), and
// keystrokes inside it stay on the fast path.
test('margin marks stay structured as canonical-only blocks', opts, async () => {
  await eng?.close();
  eng = null;
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  try {
    const r = await e.open(
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '',
        para('Plain opening'),
        '',
        para('Noted\\marginpar{margin!} middle'),
        '',
        para('Plain closing'),
        '',
        '\\end{document}',
        '',
      ].join('\n')
    );
    assert.equal(r.mode, 'structured', `stays structured (${r.modeReasons?.join('; ')})`);
    await drain(e);
    const bi = e.blocks.findIndex((b) => /marginpar/.test(b.text));
    assert.ok(bi >= 0, 'margin block found');
    assert.equal(e.blocks[bi].fidelity?.level, 'canonical-only', 'canonical-only tier');
    assert.ok((e.blocks[bi].galley?.items?.length ?? 0) > 0, 'body text typeset in-chain');
    // the display list advertises the band for referees/clients
    const dls = e.getDisplayLists();
    const hasBand = dls.some((dl) => dl.commands.some((c) => c.op === 'canon'));
    assert.ok(hasBand, "display list carries the 'canon' band");
    // keystroke inside the margin block stays on the fast path
    const at = e.getSource().indexOf('margin!') + 'margin!'.length;
    const r2 = await e.edit(at, at, '!');
    assert.ok((r2.stats?.typesetUs ?? 1e9) < 5_000_000, 'edit stays fast');
    await drain(e);
    assert.equal(
      e.blocks.find((b) => /marginpar/.test(b.text))?.fidelity?.level,
      'canonical-only',
      'tier survives the edit'
    );
  } finally {
    await e.close();
  }
});

// A backward reference whose label moves to a value that ALREADY appears in
// the referring block's rendered text ("section 3 … equation (2)" with the
// equation moving 2→3). The old resolved-check matched substrings of the
// rendered text and skipped the retypeset, freezing the stale "(2)" forever
// (found by the fuzzer: corpus/06 seed 1, burst 2). resolvedInGalley now
// compares the exact values injected at typeset time (galley.tdomRefVals).
test('backward ref updates when the label moves to a value already visible in the block', opts, async () => {
  await eng?.close();
  eng = null;
  const refsDoc = readFileSync(
    fileURLToPath(new URL('../corpus/06-refs-heavy.tex', import.meta.url)),
    'utf8'
  );
  rmSync(WORK2, { recursive: true, force: true });
  const e = new CheckpointEngine({ workDir: WORK2 });
  try {
    await e.open(refsDoc);
    await drain(e);
    // a new numbered equation ahead of e:y/e:z renumbers both; the Alpha
    // block (which renders \eqref{e:z} AND the digit 3 via \ref{s:c}) must
    // re-render with the new (3)
    const anchor = 'resolve only through the label table.';
    const at = e.getSource().indexOf(anchor) + anchor.length;
    await e.edit(at, at, '\n\n\\begin{equation}\n  q^2 = p\n\\end{equation}\n');
    await drain(e);
    const incremental = { signature: signature(e), ids: e.blocks.map(block => block.id) };
    const finalSrc = e.getSource();
    await e.close();
    const scratch = new CheckpointEngine({ workDir: WORK2 + '-scratch' });
    try {
      await scratch.open(finalSrc);
      await drain(scratch);
      assert.equal(incremental.ids.length, scratch.blocks.length, 'same segmentation');
      const a = incremental.signature;
      const b = signature(scratch);
      const mismatches = [];
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) mismatches.push(`#${i} ${incremental.ids[i]}`);
      }
      assert.deepEqual(mismatches, [], 'every block identical to from-scratch');
    } finally {
      await scratch.close();
      rmSync(WORK2 + '-scratch', { recursive: true, force: true });
    }
  } finally {
    await e.close();
  }
});

sharedTest('native forced breaks retain adjacent material without phantom pages or rescue work', opts, async () => {
  await eng.open(String.raw`\documentclass{article}
\begin{document}
Ordinary prose before the rescued material.

\begin{center}Rescued material with a forced break.\end{center}
\newpage

Ordinary prose after the rescued material.
\clearpage

Ordinary prose on the third page.
\end{document}`);
  await drain(eng);
  assert.equal(eng.blocks.some(block => block.rescued || block.galley?.tdomPendingPaint), false);
  assert.equal(eng.rescueQueue.size, 0);
  assert.equal(eng.pages.length, 3);
  const text = eng.getDisplayLists().map(page => page.commands
    .filter(command => command.op === 'glyphs').map(command => command.text).join('').replace(/\s/g, ''));
  assert.match(text[0], /Rescuedmaterialwithaforcedbreak/);
  assert.match(text[1], /Ordinaryproseafter/);
  assert.match(text[2], /Ordinaryproseonthethirdpage/);
  assert.doesNotMatch(eng.rootLogRef?.() ?? '', /Output routine didn't use all of/,
    'the native output routine must consume box255 through TeX');
  const at = eng.getSource().indexOf('Ordinary prose before') + 'Ordinary prose'.length;
  const report = await eng.edit(at, at, ' edited');
  assert.ok(report.stats.blocksTypeset <= 2, 'adjacent prose stays bounded');
  await drain(eng);
  assert.equal(eng.blocks.some(block => block.galley?.tdomPendingPaint), false);
});


sharedTest('resident forced output retains material before and after a page break', opts, async () => {
  await eng.open(String.raw`\documentclass{article}
\begin{document}
Before forced output.\par
\pagebreak
After forced output.\par
\end{document}`);
  await drain(eng);
  assert.equal(eng.mode, 'structured');
  const text = eng.getDisplayLists().flatMap(page => page.commands)
    .filter(command => command.op === 'glyphs').map(command => command.text).join('');
  assert.match(text.replace(/\s/g, ''), /Beforeforcedoutput/);
  assert.match(text.replace(/\s/g, ''), /Afterforcedoutput/);
  assert.doesNotMatch(eng.rootLogRef?.() ?? '', /Output routine didn't use all of/);
});

test('decorated boxes retain private PDF resources across capture, resize, and sibling edits', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-private-pdf-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  const source = String.raw`\documentclass{article}
\usepackage[textheight=110pt]{geometry}
\usepackage[most]{tcolorbox}
\usepackage{hyperref}
\begin{document}
Before.

\begin{tcolorbox}[enhanced,title=Notice,interior style={left color=white,right color=blue!30},underlay={\draw[red,line width=2pt] (frame.south west)--(frame.north east);}]
ResourceWitness alpha.
\end{tcolorbox}

After.

\begin{tcolorbox}[enhanced,interior style={left color=yellow,right color=red!50}]
SiblingResource.
\end{tcolorbox}
\end{document}`;
  const samples = [];
  const pageCounts = [];
  try {
    await e.open(source);
    await drain(e);
    await e.renderTask;
    const rootPdf = readFileSync(path.join(e.workDir, 'driver.pdf'));
    for (const [from, to] of [
      ['alpha.', 'alpha beta.'],
      ['alpha beta.', 'alpha ' + 'wrap words '.repeat(40) + 'beta.'],
      ['right color=blue!30', 'right color=green!30'],
      ['alpha ' + 'wrap words '.repeat(40) + 'beta.', 'alpha.'],
    ]) {
      const at = e.getSource().indexOf(from);
      assert.ok(at >= 0);
      const beforeHits = e.renderStats.captureHits;
      await e.edit(at, at + from.length, to);
      await e.renderTask;
      const block = e.blocks.find(b => b.text.includes('ResourceWitness'));
      const chunk = e.chunks.get(block.id);
      assert.equal(chunk?.forGalley, block.galleyHash, 'current graphics are available without canonical');
      assert.ok(e.renderStats.captureHits > beforeHits, 'ships the freshly typeset node list ' + JSON.stringify({gfx:block.galley.gfx, closure:block.galley.closure, rescued:block.rescued, stats:e.renderStats, items:block.galley.items.map(i=>i.k)}));
      assert.deepEqual(readFileSync(path.join(e.workDir, 'driver.pdf')), rootPdf, 'sibling output cannot mutate root resources');
      const chunks = new Map();
      await renderIsolatedBlock({ ...e, chunks, lastEditAt: 0,
        rescueQueue: new Map(),
        canonical: { buildLease: null, info: () => ({ inFlight: false }), waitForBuildLease: async () => {} },
      }, { block, idx: e.blocks.indexOf(block),
        chunkTargets: () => [{ key: block.id, page: 1, w: chunk.wBp, h: chunk.hBp }],
        asyncRepaginate() {},
      });
      const cold = chunks.get(block.id);
      assert.ok(cold?.editPdf, 'independent cold PDF exists');
      const images = [];
      for (const [label, bytes] of [['resident', chunk.editPdf], ['cold', cold.editPdf]]) {
        const pdf = path.join(root, label + '.pdf');
        const raster = path.join(root, label);
        writeFileSync(pdf, bytes);
        await promisify(execFile)('pdftoppm', ['-f', '1', '-singlefile', '-r', '72', pdf, raster]);
        images.push(readFileSync(raster + '.ppm'));
      }
      assert.equal(createHash('sha256').update(images[0]).digest('hex'), createHash('sha256').update(images[1]).digest('hex'),
        'capture pixels equal independent cold typesetting, including changed decoration');
      samples.push(chunk.hBp);
      pageCounts.push(e.pages.length);
    }
    assert.ok(samples[1] > samples[0], 'wrapping grows the real frame');
    assert.equal(samples[3], samples[0], 'undo restores frame height');
    assert.ok(pageCounts[1] > pageCounts[0], 'growth crosses a physical page boundary');
    assert.equal(pageCounts[3], pageCounts[0], 'undo restores pagination');
    assert.deepEqual(e.diagnostics, []);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('exact box pages exclude lastskip primer material from RENDER and CAPTURE', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-primer-crop-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
Opening.\par\vskip12pt

\begin{tcolorbox}
PrimerWitness alpha.
\end{tcolorbox}

After.
\end{document}`);
    await drain(e);
    for (let editIndex = 0; editIndex < 3; editIndex++) {
      if (editIndex) {
        const at = e.getSource().indexOf('alpha') + 5;
        await e.edit(at, at, editIndex === 1 ? 'Z' : ' wrap words'.repeat(35));
      }
      await e.renderTask;
      const block = e.blocks.find(b => b.text.includes('PrimerWitness'));
      const idx = e.blocks.indexOf(block);
      assert.ok(JSON.parse(e.blocks[idx - 1].stateVec).at(-1) > 0, 'nonzero previous skip exercises the primer');
      const chunk = e.chunks.get(block.id);
      assert.equal(chunk?.forGalley, block.galleyHash);
      const pdf = path.join(root, 'chunk.pdf');
      writeFileSync(pdf, chunk.editPdf);
      const { stdout } = await promisify(execFile)('pdfinfo', [pdf]);
      const size = stdout.match(/Page size:\s+([\d.]+) x ([\d.]+) pts/);
      assert.ok(size, 'tight PDF dimensions available');
      assert.ok(Math.abs(Number(size[2]) - chunk.hBp) < 0.02,
        `PDF height ${size[2]} matches the display extent ${chunk.hBp}; no invisible primer is shipped`);
      if (editIndex) assert.ok(e.renderStats.captureHits > 0);
      const chunks = new Map();
      await renderIsolatedBlock({ ...e, chunks, lastEditAt: 0,
        rescueQueue: new Map(),
        canonical: { buildLease: null, info: () => ({ inFlight: false }), waitForBuildLease: async () => {} },
      }, { block, idx,
        chunkTargets: () => [{ key: block.id, page: 1, w: chunk.wBp, h: chunk.hBp }],
        asyncRepaginate() {},
      });
      const images = [];
      for (const [label, bytes] of [['resident', chunk.editPdf], ['cold', chunks.get(block.id)?.editPdf]]) {
        const pdfPath = path.join(root, label + '.pdf');
        const raster = path.join(root, label);
        writeFileSync(pdfPath, bytes);
        await promisify(execFile)('pdftoppm', ['-f', '1', '-singlefile', '-r', '72', pdfPath, raster]);
        images.push(readFileSync(raster + '.ppm'));
      }
      assert.deepEqual(images[0], images[1], 'resident and cold preserve the same frame, including after wrapping');
    }
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('stable native prose paints before graphics verification and retains burst work', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-plain-preview-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  const source = String.raw`\documentclass{article}
\usepackage{fontspec}
\usepackage{tcolorbox}
\begin{document}
Lead.

PlainMarker abcd.

\begin{tcolorbox}
Next graphics witness.
\end{tcolorbox}

Tail.
\end{document}`;
  try {
    await e.open(source);
    await drain(e);
    const original = e.blocks.find(b => b.text.includes('PlainMarker'));
    const witness = plainPreviewWitness(original);
    assert.ok(witness, JSON.stringify({ closure: original.closure, galley: original.galley, fidelity: original.fidelity }));
    const admission = { blockId: original.id, witness };
    for (const mutate of [
      b => { b.galley.items.find(i => i.k === 'box').h += 1; },
      b => { b.galley.state.extra = 1; },
      b => { b.galley.items.push({ k: 'glue', a: 1 }); },
      b => { b.galley.tdomSourceCatcodesSafe = false; },
      b => { b.galley.events = [{ kind: 'write' }]; },
      b => { b.closure.native = false; },
    ]) {
      const changed = structuredClone(original);
      mutate(changed);
      assert.equal(canDeferPlainVerification(admission, witness, changed), false);
    }
    for (const char of ['a', 'b', 'c']) {
      const at = e.getSource().indexOf('abcd') + 4;
      const report = await e.edit(at, at, char);
      assert.equal(report.stats.blocksTypeset, 1, 'graphics neighbor is not on the response path: ' + JSON.stringify({ char,
        before: witness, after: plainPreviewWitness(e.blocks.find(b => b.id === original.id)),
        stats: report.stats }));
      assert.equal(report.stats.chainVerdict, 'verify', 'preview does not claim suffix convergence');
      assert.equal(e.pendingChain?.plainBlockId, original.id, 'every burst retains verification');
    }
    await drain(e);
    assert.equal(e.pendingChain, null, 'verification actually finishes');
    const at = e.getSource().indexOf('abcd') + 4;
    const wrap = await e.edit(at, at, ' wrap words'.repeat(45));
    assert.notEqual(wrap.stats.chainVerdict, 'verify', 'changed layout retains ordinary foreground verification');
    await drain(e);
    const finalSource = e.getSource();
    const incremental = signature(e);
    await e.close();
    const fresh = new CheckpointEngine({ workDir: path.join(root, 'fresh') });
    try {
      await fresh.open(finalSource);
      await drain(fresh);
      assert.deepEqual(signature(fresh), incremental, 'deferred result equals a fresh engine');
    } finally { await fresh.close(); }
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('active ordinary-looking source characters cannot grant a native plain preview', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-active-source-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage{fontspec}
\usepackage{tcolorbox}
${'\\catcode`\\!=13 \\def!{X}'}
\begin{document}
ActiveMarker !abcd.

\begin{tcolorbox}Next.\end{tcolorbox}
\end{document}`);
    await drain(e);
    const block = e.blocks.find(b => b.text.includes('ActiveMarker'));
    assert.equal(block.galley.tdomSourceCatcodesSafe, false);
    const at = e.getSource().indexOf('abcd') + 4;
    const report = await e.edit(at, at, 'e');
    assert.notEqual(report.stats.chainVerdict, 'verify');
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A newer warm for the same region used to SIGKILL the running warm walk's
// in-flight STEP child, the walk's only continuation, so viewer, file-focus
// and caret warms for one region each restarted from one distant checkpoint.
test('a superseding warm resumes from the boundary the earlier walk reached', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-warm-resume-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = 3;
  const slow = String.raw`\count255=0 \loop\advance\count255 by 1 \ifnum\count255<3000000 \repeat`;
  try {
    await e.open(`\\documentclass{article}\n\\begin{document}\n${
      Array.from({ length: 40 }, (_, i) => `Paragraph${i} ${slow}.`).join('\n\n')}\n\\end{document}\n`);
    const nearest = (i) => Math.max(0, ...[...e.checkpoints.keys()].filter((k) => k <= i));
    let target = 1;
    for (let i = 1; i < e.blocks.length - 1; i++) if (i - nearest(i) > target - nearest(target)) target = i;
    const from = nearest(target);
    assert.ok(target - from >= 8, 'the target starts far from every resident checkpoint');
    // A STEP walk's frontier lives only between blocks; count re-adopted
    // galleys to know the first walk is well past its starting checkpoint.
    const galleys = e.blocks.map((block) => block.galley);
    const replayed = () => e.blocks.slice(from, target).filter((block, i) => block.galley !== galleys[from + i]).length;
    const first = e.warmEditOffset(e.blocks[target].start);
    for (let i = 0; i < 6000 && replayed() < 3; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(replayed() >= 3 && replayed() < target - from, 'the first walk is mid-region');
    // the caret settles one block earlier: only the reached boundary is closer than `from`
    const second = await e.warmEditOffset(e.blocks[target - 1].start);
    assert.equal((await first).status, 'superseded');
    assert.equal(second.status, 'ready');
    assert.ok(second.from > from + 1, `resumed at ${second.from}, not at the first walk's start ${from}`);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('warming a cold page supplies every exact neighbor before an included box edit', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-warm-page-'));
  const child = path.join(root, 'child.tex');
  writeFileSync(child, String.raw`\begin{tcolorbox}[enhanced,title=Target]
TargetWitness $x^2$.
\end{tcolorbox}`);
  const e = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  const previousHot = process.env.TDOM_RENDER_HOT_MAX;
  process.env.TDOM_RENDER_HOT_MAX = '1';
  const missing = page => e.getDisplayLists().find(item => item.page === page)?.commands.filter(command =>
    command.op === 'pending-exact' || command.op === 'chunk' && command.st);
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
First page.
\newpage

\begin{tcolorbox}[enhanced,title=Neighbor]
NeighborWitness.
\end{tcolorbox}

\input{child.tex}
\end{document}`);
    assert.ok(missing(2).length > 0, 'cold page starts without exact graphics');
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    const warmed = await e.warmPage(2);
    assert.equal(warmed.status, 'ready');
    await e.renderTask;
    assert.deepEqual(missing(2), [], 'unchanged neighbor cannot block the next atomic page paint');
    writeFileSync(child, readFileSync(child, 'utf8').replace('x^2', 'x^3'));
    const report = await e.refresh();
    assert.ok(report.stats.blocksTypeset <= 2, 'child uses the warmed page checkpoint');
    await e.renderTask;
    assert.deepEqual(missing(2), []);
    assert.equal(e.pages.length, 2);
    assert.equal(e.rescueQueue.size, 0);
  } finally {
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('warming a page starts at its own first block when the one before it ends there', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-warm-abut-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  try {
    await e.open(String.raw`\documentclass{article}
\begin{document}
First page.

\clearpage
\section*{Second page}
Its text.
\end{document}`);
    const first = e.blocks.find(block => block.id === e.pages[1].draw[0].u.blockId);
    const before = e.blocks[e.blocks.indexOf(first) - 1];
    assert.equal(before.end, first.start, 'the two abut');
    const warmed = await e.warmPage(2);
    assert.equal(e.blocks[warmed.target].id, first.id);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('input preserves attached paragraph geometry and child editing addresses', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-input-paragraph-'));
  const child = path.join(root, 'child.tex');
  const childText = String.raw`\begin{tcolorbox}
AttachedWitness $x^2$.
\end{tcolorbox}`;
  writeFileSync(child, childText);
  const prefix = String.raw`\documentclass{article}
\usepackage{tcolorbox}
\begin{document}
\par\medskip\noindent\textbf{(1)}\quad
`;
  const suffix = '\n\\par\\medskip\nTailWitness.\n\\end{document}';
  const geometry = e => e.pages.map(page => page.draw.map(draw =>
    [draw.y, draw.u.h, draw.u.d]));
  const e = new CheckpointEngine({ workDir: path.join(root, 'mapped'), docDir: root });
  let expected;
  try {
    await e.open(prefix + '\\input{child.tex}' + suffix);
    await drain(e);
    expected = geometry(e);
    const block = e.blocks.find(b => b.text.includes('AttachedWitness'));
    assert.ok(block.text.includes('\\textbf{(1)}'), 'the open parent paragraph stays with its box');
    const regions = e.getDOM().blocks.flatMap(b => b.editRegions);
    const math = regions.find(region => region.value === 'x^2');
    assert.equal(math.source.file, child);
    assert.equal(math.source.start.line, 2);
    assert.equal(math.source.start.column, childText.split('\n')[1].indexOf('x^2') + 1);
    assert.equal((await e.warmEditOffset(childText.indexOf('x^2'), child)).status, 'ready');
  } finally { await e.close(); }
  const continuous = new CheckpointEngine({ workDir: path.join(root, 'continuous'), docDir: root });
  try {
    await continuous.open(prefix + childText + suffix);
    await drain(continuous);
    assert.deepEqual(geometry(continuous), expected, 'input adds no paragraph or box spacing');
  } finally {
    await continuous.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('deferred root and include edits converge, report errors, and recover exact page counts', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-closure-convergence-'));
  const child = path.join(root, 'child.tex');
  writeFileSync(child, 'ChildWitnessA.\n');
  const e = new CheckpointEngine({ workDir: path.join(root, 'work'), docDir: root });
  e.canonical.displayDebounceMs = 10;
  e.canonical.displayCooldownFactor = 0;
  const replace = async (from, to) => {
    const at = e.getSource().indexOf(from);
    assert.ok(at >= 0, from);
    return e.edit(at, at + from.length, to);
  };
  const exact = async (marker, pages) => {
    await e.canonical.settle();
    const info = e.canonical.info();
    assert.equal(info.error, null);
    assert.equal(info.rev, e.srcRev);
    assert.equal(info.pageCount, pages);
    assert.match((await e.canonical.pageTexts(info.id)).join('\n'), new RegExp(marker));
  };
  try {
    await e.open(String.raw`\documentclass{article}
\newcount\linecount
\newcommand{\lines}[1]{\loop\ifnum\linecount<#1\advance\linecount by1 X\repeat}
\newif\ifanswers\answerstrue
\begin{document}
RootWitnessA.

\newpage
\input{child.tex}

\newpage AnswerWitness.
\end{document}`);
    await exact('RootWitnessA', 3);
    const childBlock = e.blocks.findIndex(block => block.file === child || block.sourceParts?.some(part => part.file === child));
    assert.ok(childBlock > 0);
    const childWarm = await e.warmEditOffset(3, child);
    assert.equal(childWarm.target, childBlock, 'child offsets must never warm a root block');
    assert.equal(childWarm.status, 'ready');
    const rootWarm = await e.warmEditOffset(e.getSource().indexOf('RootWitnessA'));
    assert.equal(e.blocks[rootWarm.target].file ?? e.file, e.file);
    assert.equal((await e.warmEditOffset(3, path.join(root, 'missing.tex'))).reason, 'unknown-source');
    const rootEdit = await replace('RootWitnessA', 'RootWitnessB');
    assert.notEqual(rootEdit.stats.chainVerdict, 'closure-deferred');
    await exact('RootWitnessB', 3);
    writeFileSync(child, 'ChildWitnessB.\n');
    const childEdit = await e.refresh();
    assert.notEqual(childEdit.stats.chainVerdict, 'closure-deferred');
    await exact('ChildWitnessB', 3);

    // An unused environment-opening macro is valid TeX but deliberately
    // beyond the lexical gate. Exact convergence cannot need its approval.
    const deferred = await replace('\\begin{document}', String.raw`\newcommand{\startquote}{\begin{quote}}
\begin{document}`);
    assert.equal(deferred.stats.chainVerdict, 'closure-deferred');
    assert.equal(deferred.canonical.scheduledRev, deferred.srcRev);
    assert.match(deferred.canonical.fallbackReason, /^closure-deferred:/);
    assert.ok(deferred.canonical.scheduledInMs < 1000, 'display cadence without a viewer request');
    await replace('RootWitnessB', 'RootWitnessC');
    writeFileSync(child, 'ChildWitnessC.\n');
    const newest = await e.refresh();
    assert.equal(newest.canonical.scheduledRev, e.srcRev, 'latest included input owns fallback');
    await exact('ChildWitnessC', 3);
    assert.match((await e.canonical.pageTexts()).join('\n'), /RootWitnessC/);

    const goodId = e.canonical.info().id;
    await replace('\\end{document}', '\\begin{quote}\n\\end{document}');
    await e.canonical.settle();
    assert.ok(e.canonical.info().error);
    assert.equal(e.canonical.info().errorRev, e.srcRev);
    assert.equal(e.canonical.info().id, goodId, 'syntax failure retains last-good PDF');
    await replace('\\begin{quote}\n\\end{document}', '\\end{document}');
    await exact('RootWitnessC', 3);
    await replace('\\newpage AnswerWitness.', '\\ifanswers\\newpage AnswerWitness.\\fi');
    await exact('AnswerWitness', 3);
    await replace('\\answerstrue', '\\answersfalse');
    await exact('RootWitnessC', 2);
    await replace('\\newpage\n\\input{child.tex}', '\\input{child.tex}');
    await exact('ChildWitnessC', 1);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an asynchronous title rescue regenerates downstream math and footnote chunks', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-rescue-exact-successor-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  let targetId, reports = 0, replayHeld = false, oldHash;
  let rendered;
  const oldRendered = new Promise(resolve => { rendered = resolve; });
  const fulfill = e._fulfill.bind(e);
  e._fulfill = (key, value) => {
    if (key.startsWith('galley:') && value?.items?.some(item => item.k === 'ins')) {
      targetId ??= key.slice('galley:'.length);
      if (key === 'galley:' + targetId && ++reports === 1) {
        const set = e.chunks.set.bind(e.chunks);
        e.chunks.set = (chunkKey, chunk) => {
          const result = set(chunkKey, chunk);
          if (chunkKey === targetId + '@fn0') {
            oldHash ??= chunk.forGalley;
            rendered();
          }
          return result;
        };
      } else if (key === 'galley:' + targetId && reports === 2) {
        // Make the old render win this race before the rescue adopts the
        // corrected paragraph. The successor must then get a new render.
        replayHeld = true;
        oldRendered.then(() => fulfill(key, value));
        return;
      }
    }
    fulfill(key, value);
  };
  try {
    await e.open(String.raw`\documentclass{article}
\usepackage{amsmath}
\title{A title}\author{Author}\date{}
\begin{document}
\maketitle

\section{Text}
A formula $x^2$\pdfextension literal{0 g} followed by a footnote.\footnote{FootnoteWitness \setbox0\hbox{y}\saveboxresource0 \useboxresource\lastsavedboxresourceindex.}

Tail.
\end{document}`);
    await drain(e);
    await e.renderTask;
    const block = e.blocks.find(item => item.id === targetId);
    assert.ok(replayHeld, 'the asynchronous rescue actually revisited the paragraph');
    assert.notEqual(block.galleyHash, oldHash, 'the test crosses a real galley generation change');
    for (const key of [targetId, targetId + '@fn0']) {
      assert.equal(e.chunks.get(key)?.forGalley, block.galleyHash, key + ' must describe the corrected paragraph');
    }
    assert.ok(e.getDisplayLists().some(page => page.commands.some(command =>
      command.op === 'chunk' && command.chunk === targetId + '@fn0' && !command.st)));
  } finally {
    rendered();
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a cold page edit retains its native owners and prepares unchanged exact neighbors', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-cold-edit-page-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = 4;
  const previousHot = process.env.TDOM_RENDER_HOT_MAX;
  process.env.TDOM_RENDER_HOT_MAX = '1';
  const missing = page => e.getDisplayLists().find(item => item.page === page)?.commands.filter(command =>
    command.op === 'pending-exact' || command.op === 'chunk' && command.st);
  const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
` + Array.from({ length: 12 }, (_, index) => String.raw`
\begin{tcolorbox}[enhanced,title=Neighbor]
Neighbor ${index}.
\end{tcolorbox}

\begin{tcolorbox}[enhanced,title=Target]
Target${index} $x^2$.
\end{tcolorbox}

\newpage

`).join('') + '\\end{document}';
  try {
    await e.open(source);
    assert.equal(e.renderHold.size, 0, 'unqueued cold work must not monopolize the render holds');
    const target = e.blocks.findIndex((block, index) => {
      const number = /Target(\d+) /.exec(block.text)?.[1];
      return number != null && Number(number) > 0 && Number(number) < 11 && !e.checkpoints.has(index);
    });
    assert.ok(target >= 0, 'a target starts outside the resident budget');
    const targetNumber = Number(/Target(\d+) /.exec(e.blocks[target].text)[1]);
    const targetPage = targetNumber + 1;
    assert.ok(missing(targetPage).length > 0);
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    const tailMarker = 'Target11 $x^';
    const tailAt = e.getSource().indexOf(tailMarker) + tailMarker.length;
    const tailReport = await e.edit(tailAt, tailAt + 1, '3');
    assert.ok(tailReport.stats.blocksTypeset <= 3,
      'a first edit on the final visible page starts with its unchanged neighbor');
    await e.renderTask;
    assert.deepEqual(missing(12), [], 'the final page has fresh exact neighbors before canonical');
    for (const exponent of ['3', '4']) {
      const marker = `Target${targetNumber} $x^`;
      const at = e.getSource().indexOf(marker) + marker.length;
      const report = await e.edit(at, at + 1, exponent);
      assert.ok(e.checkpoints.has(target), 'the edit input remains available before async rendering');
      assert.ok(e.checkpoints.has(target + 1), 'the current node capture remains available');
      if (exponent === '4') assert.ok(report.stats.blocksTypeset <= 2, 'typing twice must not repeat a cold prefix walk');
      await e.renderTask;
      assert.deepEqual(missing(targetPage), [], 'unchanged neighbor and changed box are both paintable without canonical');
      assert.equal(e.renderHold.size, 0, 'completed renders relinquish their temporary owners');
    }
  } finally {
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a word edit does not replay cold exact neighbors with retained native owners', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-retained-page-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = 8;
  e.canonical.schedule = () => {};
  const previousHot = process.env.TDOM_RENDER_HOT_MAX;
  process.env.TDOM_RENDER_HOT_MAX = '1';
  try {
    await e.open(String.raw`\documentclass{article}
\begin{document}
Watch the paragraph.

Unchanged convergence paragraph.

\[x^2\pdfextension literal{0 g}\]

\[y^2\pdfextension literal{0 g}\]

\[z^2\pdfextension literal{0 g}\]
\end{document}`);
    assert.ok(e.blocks.length + 1 <= e.maxCheckpoints);
    assert.ok(e.blocks.some(block => block.needsRender && e.chunks.get(block.id)?.forGalley !== block.galleyHash));
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    const at = e.getSource().indexOf('Watch');
    const result = await e.edit(at, at + 5, 'Check');
    assert.ok(result.stats.blocksTypeset <= 2, `edited + convergence probe only (got ${result.stats.blocksTypeset})`);
    await e.renderTask;
    assert.ok(e.getDisplayLists().every(page => page.commands.every(command =>
      command.op !== 'pending-exact' && !(command.op === 'chunk' && command.st))));
  } finally {
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a cold upper-page box edit prepares the exact material below its convergence point', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-cold-upper-page-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = 4;
  e.canonical.schedule = () => {};
  const previousHot = process.env.TDOM_RENDER_HOT_MAX;
  process.env.TDOM_RENDER_HOT_MAX = '1';
  const missing = page => e.getDisplayLists().find(item => item.page === page)?.commands.filter(command =>
    command.op === 'pending-exact' || command.op === 'chunk' && command.st);
  const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\usepackage{amsmath}
\begin{document}
` + Array.from({ length: 12 }, (_, index) => String.raw`
\begin{tcolorbox}[title=Heading${index}]Unchanged heading.\end{tcolorbox}

\begin{tcolorbox}Upper${index} text is edited here.\end{tcolorbox}

\begin{tcolorbox}Lower${index} text stays unchanged.\end{tcolorbox}

\[\frac{x+1}{y+1}\]

\begin{tcolorbox}Another${index} box stays unchanged.\end{tcolorbox}

\[\sum_{k=1}^{n} k\]

\[\int_0^1 x^2\,dx\]

\newpage

`).join('') + '\\end{document}';
  try {
    await e.open(source);
    assert.equal(e.pages.length, 12);
    // (the fraction's line bridges with its twin glyphs now that its bar is a
    // rectangle; the box and the other two formulas wait for their pixels)
    assert.ok(missing(7).length >= 4, 'the target starts with cold exact neighbors');
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    const at = e.getSource().indexOf('Upper6') + 'Upper6'.length;
    await e.edit(at, at, ' has more text which changes the height of this upper box. '.repeat(3));
    await e.renderTask;
    assert.deepEqual(missing(7), [], 'the lower equations must not wait for an isolated cold compile');
    assert.equal(e.pages.length, 12);
  } finally {
    if (previousHot === undefined) delete process.env.TDOM_RENDER_HOT_MAX;
    else process.env.TDOM_RENDER_HOT_MAX = previousHot;
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('native exact renders preserve decoration ink outside the logical box', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-overhanging-ink-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  const source = String.raw`\documentclass{article}
\usepackage[most]{tcolorbox}
\begin{document}
\begin{tcolorbox}[enhanced,before skip=0pt,after skip=0pt,
  overlay={\fill[black] ([xshift=-12bp]frame.north west)
    rectangle ([xshift=-4bp,yshift=-10bp]frame.north west);}]
Inside $x^2$.
\end{tcolorbox}
\end{document}`;
  try {
    await e.open(source);
    for (const exponent of ['2', '3']) {
      if (exponent !== '2') {
        const at = e.getSource().indexOf('x^2') + 2;
        await e.edit(at, at + 1, exponent);
      }
      await e.renderTask;
      const block = e.blocks.find(item => item.text.includes('Inside'));
      const chunk = e.chunks.get(block.id);
      assert.equal(chunk?.forGalley, block.galleyHash);
      const command = e.getDisplayLists().flatMap(page => page.commands)
        .find(item => item.op === 'chunk' && item.chunk === block.id);
      const textLeft = 72 + e.geometry.oddsidemargin;
      assert.ok(Math.abs(command.x - chunk.xBp - textLeft) < 0.02,
        'the padded image preserves the logical text origin');
      const pdf = path.join(root, `ink-${exponent}.pdf`);
      const raster = path.join(root, `ink-${exponent}`);
      writeFileSync(pdf, chunk.editPdf);
      await promisify(execFile)('pdftoppm', [
        '-f', '1', '-singlefile', '-gray', '-r', '72',
        '-x', String(Math.round(-chunk.xBp) - 10), '-y', '2',
        '-W', '4', '-H', '4', pdf, raster,
      ]);
      const pgm = readFileSync(raster + '.pgm');
      assert.match(pgm.subarray(0, 32).toString('latin1'), /^P5\s+4\s+4\s+255\s/);
      assert.ok(pgm.subarray(-16).every(value => value < 16),
        'the black decoration remains visible left of the TeX box in RENDER and CAPTURE');
    }
    assert.ok(e.renderStats.captureHits > 0);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cold native prefix replay advances only its fresh continuation and preserves TeX definitions', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-prefix-continuation-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = Math.min(e.checkpointCeiling, 8);
  const source = String.raw`\documentclass{article}
\newcommand{\VisibleWord}{seed}
\begin{document}
` + Array.from({ length: 70 }, (_, index) => String.raw`
\gdef\VisibleWord{word${index}}

TARGET${index} uses \VisibleWord. Ordinary text continues with the inherited definition.

`).join('') + '\\end{document}';
  let finalSource, expected;
  let checkpointExcess = 0;
  let checkpointExcessState = null;
  const onMessage = e._onMessage.bind(e);
  e._onMessage = (peer, message) => {
    const result = onMessage(peer, message);
    const temporaryOwnerPeers = new Set([
      ...e.editHold.map(index => e.checkpoints.get(index)),
      ...[...e.renderHold.keys()].map(index => e.checkpoints.get(index)),
      ...[...(e.activeResidentRenderCheckpoints?.values() ?? [])].map(owner => owner.peer),
    ].filter(Boolean));
    // The previous cap preserves the JOB input and generated continuation.
    // CKPT is observed here before the current job's cap retires that carry,
    // so one newly materialized continuation may exist for this callback.
    const incoming = message.kind === 'CKPT' ? 1 : 0;
    const excess = distinctCheckpointPeerCount(e.checkpoints) -
      e.maxCheckpoints - temporaryOwnerPeers.size - 2 - incoming;
    if (excess > checkpointExcess) {
      checkpointExcess = excess;
      checkpointExcessState = {
        checkpoints: distinctCheckpointPeerCount(e.checkpoints),
        checkpointIndices: [...e.checkpoints.keys()],
        keep: [...(e.checkpointKeepCache ?? [])],
        temporaryOwners: temporaryOwnerPeers.size,
        incoming,
        editHold: [...e.editHold],
        renderHold: [...e.renderHold.keys()],
        activeRender: [...(e.activeResidentRenderCheckpoints?.values() ?? [])].map(owner => owner.index),
        jobInput: [...e.checkpoints].filter(([, candidate]) => candidate === e.jobInput).map(([index]) => index),
        continuation: e.currentJob?.ckptIdx ?? null,
      };
    }
    return result;
  };
  try {
    await e.open(source);
    assert.equal(checkpointExcess, 0,
      `checkpoint count stays bounded during every boot step: ${JSON.stringify(checkpointExcessState)}`);
    const settledOwnerPeers = new Set([
      ...e.editHold.map(index => e.checkpoints.get(index)),
      ...[...e.renderHold.keys()].map(index => e.checkpoints.get(index)),
      ...[...(e.activeResidentRenderCheckpoints?.values() ?? [])].map(owner => owner.peer),
    ].filter(Boolean));
    assert.ok(
      distinctCheckpointPeerCount(e.checkpoints) <= e.maxCheckpoints + settledOwnerPeers.size + 2,
      'after the callback cap, only coverage, temporary owners, JOB input, and continuation remain'
    );
    assert.equal(e.calibrateInitialHeap, false, 'initial body fonts have a completed heap calibration');
    const liveFloor = e.confirmedLiveHeapKb;
    assert.ok(liveFloor > 0, 'the native collector reported a live heap baseline');
    const coverage = [...e.checkpointKeepCache];
    const firstParagraph = e.getSource().indexOf('TARGET0');
    await e.warmEditOffset(firstParagraph);
    assert.deepEqual([...e.checkpointKeepCache], coverage,
      'warming unchanged text leaves the document coverage plan stable');
    const candidates = e.blocks.map((block, index) => {
      const marker = /TARGET\d+/.exec(block.text)?.[0];
      const prefix = Math.max(...[...e.checkpoints.keys()].filter(boundary => boundary <= index));
      return { index, marker, distance: index - prefix };
    }).filter(item => item.marker && item.distance >= 5).sort((a, b) => b.distance - a.distance);
    assert.ok(candidates.length > 0, 'a cold target spans multiple native definitions');
    const target = candidates[0];
    const rootPid = e.checkpoints.get(0).pid;
    const announcements = [];
    const recordMessage = e._onMessage.bind(e);
    e._onMessage = (peer, message) => {
      if (message.kind === 'FORKED') announcements.push({ pid: message.pid, parent: peer.pid });
      return recordMessage(peer, message);
    };
    const input = e.checkpoints.get(target.index - target.distance);
    const send = input.send.bind(input);
    const jobHeaders = [];
    input.send = message => {
      if (message.startsWith('JOB ')) jobHeaders.push(message.trim().split(/\s+/));
      return send(message);
    };
    const at = e.getSource().indexOf(target.marker) + target.marker.length;
    const report = await e.edit(at, at, 'x');
    assert.ok(report.stats.blocksTypeset >= 5);
    assert.ok(jobHeaders.some(header => header[5] === 'F' && Number(header[6]) >= liveFloor),
      'a cold prefix can reuse the confirmed heap of fonts loaded later in the document');
    assert.ok(announcements.some(item => item.pid === item.parent), 'the prefix reuses a transient process');
    assert.equal(e.checkpoints.get(0).pid, rootPid, 'the frozen root is never consumed');
    await drain(e);
    finalSource = e.getSource();
    expected = signature(e);
  } finally {
    await e.close();
  }
  const fresh = new CheckpointEngine({ workDir: path.join(root, 'fresh') });
  try {
    await fresh.open(finalSource);
    await drain(fresh);
    assert.deepEqual(signature(fresh), expected, 'every native galley and exit state matches a fresh run');
  } finally {
    await fresh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed prefix STEP restores its input and a known native hold is replayed by JOB', opts, async () => {
  await eng?.close();
  eng = null;
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-prefix-step-recovery-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  e.checkpointCeiling = Math.min(e.checkpointCeiling, 4);
  e.canonical.schedule = () => {};
  const source = String.raw`\documentclass{article}
\newcommand{\VisibleWord}{seed}
\begin{document}
` + Array.from({ length: 90 }, (_, index) => String.raw`
RECOVERY${index} uses \VisibleWord. Ordinary text keeps the inherited definition.

`).join('') + '\\end{document}';
  let injectedId = null;
  let injectedStepIndex = null;
  let injectedStepKeep = null;
  let pendingStep = null;
  let pendingStepIndex = null;
  let pendingStepKeep = null;
  let injectStepFailure = true;
  const commands = [];
  const wrapped = new WeakSet();
  const wrapPeer = (peer) => {
    if (wrapped.has(peer)) return;
    wrapped.add(peer);
    const send = peer.send.bind(peer);
    peer.send = message => {
      const header = /^(JOB|STEP)\s+(\S+)\s+(\d+)/.exec(message);
      if (header) {
        commands.push({ command: header[1], id: header[2], index: Number(header[3]) - 1 });
        if (injectStepFailure && header[1] === 'STEP') {
          pendingStep = header[2];
          pendingStepIndex = Number(header[3]) - 1;
          pendingStepKeep = new Set(e.checkpointKeepCache ?? []);
        }
      }
      return send(message);
    };
  };
  try {
    await e.open(source);
    await drain(e);
    for (const peer of e.peers) wrapPeer(peer);
    const onMessage = e._onMessage.bind(e);
    e._onMessage = (peer, message) => {
      wrapPeer(peer);
      if (injectStepFailure && message.kind === 'GALLEY' && message.id === pendingStep) {
        injectedId = message.id;
        injectedStepIndex = pendingStepIndex;
        injectedStepKeep = new Set(pendingStepKeep);
        injectStepFailure = false;
        pendingStep = null;
        pendingStepIndex = null;
        pendingStepKeep = null;
        message = {
          ...message,
          json: { ...message.json, closure: 'error', closure_error: 'injected STEP native error' },
        };
      }
      return onMessage(peer, message);
    };
    const candidates = e.blocks.map((block, index) => {
      const marker = /RECOVERY\d+/.exec(block.text)?.[0];
      const prefix = Math.max(...[...e.checkpoints.keys()].filter(boundary => boundary <= index));
      return { index, marker, distance: index - prefix };
    }).filter(item => item.marker && item.distance >= 8).sort((a, b) => b.distance - a.distance);
    assert.ok(candidates.length > 0, 'the edit has a consumptive prefix continuation');
    const target = candidates[0];
    const at = e.getSource().indexOf(target.marker) + target.marker.length;
    const first = await e.edit(at, at, 'x');
    assert.ok(injectedId, 'one previously certified STEP was made to fail');
    assert.equal(first.stats.rebooted, false, 'the consumed input is restored without a root reboot');
    assert.equal(first.stats.diagnostics.some(line => line.includes('typeset phase failed')), false);
    const held = e.blocks.find(block => block.id === injectedId);
    assert.equal(held.closure?.reason, 'native-error');
    assert.equal(held.galley?.tdomDeferred, true, 'the failed continuation itself was not adopted');

    const heldIndex = e.blocks.indexOf(held);
    assert.equal(injectedStepIndex, heldIndex);
    assert.ok(injectedStepKeep instanceof Set && !injectedStepKeep.has(heldIndex),
      'the injected input was outside the measured checkpoint skeleton when STEP consumed it');

    // Cost measurements and edit holds legitimately move the sparse
    // topology after the first recovery. Build the second, independent cold
    // gap explicitly: keep the live root, retire every successor through a
    // later target, and restore a COPY of the keep plan under which this
    // exact boundary was previously STEP-eligible.
    abortBackgroundJob(e, 'test prepares a deterministic known-hold replay gap');
    await e.bgTask.catch(() => {});
    e.bgAbort = false;
    e.checkpointKeepCache = new Set(injectedStepKeep);
    e.editHold = [];
    e.renderHold.clear();
    e.renderWant.clear();
    const previousId = e.blocks[heldIndex - 1]?.id;
    assert.equal(e.checkpointKeepCache.has(heldIndex), false);
    assert.equal(e.editHold.includes(heldIndex), false);
    assert.equal(e.renderHold.has(heldIndex), false);
    assert.equal(previousId ? e.renderWant.has(previousId) : false, false);
    assert.equal(previousId ? [...(e.rendering ?? [])].some(key => key.startsWith(previousId + ':')) : false, false,
      'the known native hold, not a grid/edit/render owner, must force JOB');

    const crossing = e.blocks.map((block, index) => ({
      index,
      marker: /RECOVERY\d+/.exec(block.text)?.[0],
    })).filter(item => item.marker && item.index >= heldIndex + 4).at(-1);
    assert.ok(crossing, 'the fixture has a distant block after STEP can resume beyond the known hold');
    const rootCheckpoint = e.checkpoints.get(0);
    assert.ok(rootCheckpoint && !rootCheckpoint.sock.destroyed,
      'the root is a real live replay frontier');
    for (const [index, peer] of [...e.checkpoints]) {
      if (index === 0 || index > crossing.index) continue;
      peer.send('DIE\n');
      if (peer.pid) e.dyingPids.add(peer.pid);
      e.checkpoints.delete(index);
    }
    assert.equal(Math.max(...[...e.checkpoints.keys()].filter(index => index <= crossing.index)), 0,
      'the warm walk starts at root and must cross the known hold');
    commands.length = 0;
    await e.warmEditOffset(e.getSource().indexOf(crossing.marker));
    const heldCommands = commands.filter(item => item.id === injectedId).map(item => item.command);
    const commandTrace = JSON.stringify(commands);
    assert.ok(commands.some(item => item.command === 'STEP' && item.index >= heldIndex + 2),
      `the same warm walk resumes STEP after the known hold; trace=${commandTrace}`);
    assert.ok(heldCommands.includes('JOB'),
      `the known native hold retains its recovery input; trace=${commandTrace}`);
    assert.equal(heldCommands.includes('STEP'), false,
      `the known native hold is never consumed in place; trace=${commandTrace}`);
    assert.equal(held.closure?.native, true, 'the valid block heals through real LuaLaTeX');
    assert.equal(held.galley?.tdomDeferred, undefined);

    const tailAt = e.getSource().indexOf(target.marker) + target.marker.length + 1;
    const second = await e.edit(tailAt, tailAt, 'y');
    assert.equal(second.stats.rebooted, false, 'normal editing continues after local recovery');
    assert.equal(second.stats.diagnostics.some(line => line.includes('typeset phase failed')), false);
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});


// ------------------------------------ cumulative multi-block anchor lineage

test('another block joins an anchored lineage only while the ledger still admits it', () => {
  // the exit state vector: structural values first, the three volatile
  // paragraph-tail locals (prevdepth, nobreak, lastskip) last
  const stateVec = '[1,2,3,4,5,6,7,8]';
  const blocks = [
    { id: 'alpha', hash: 'h-a', galleyHash: 'g-a', stateVec },
    { id: 'beta', hash: 'h-b', galleyHash: 'g-b', stateVec },
  ];
  const ledger = captureCanonicalAnchorLedger(blocks);
  assert.equal(ledger.size, 2);
  assert.equal(ledgerAdmitsBlock(ledger, blocks[1]), true, 'an untouched block is what the base typeset');
  assert.equal(ledgerAdmitsBlock(ledger, { ...blocks[1], galleyHash: 'g-b2' }), false, 'a retypeset galley is not');
  assert.equal(ledgerAdmitsBlock(ledger, { ...blocks[1], hash: 'h-b2' }), false, 'nor edited source');
  assert.equal(ledgerAdmitsBlock(ledger, { ...blocks[1], stateVec: '[1,9,3,4,5,6,7,8]' }), false,
    'nor a moved structural exit state');
  assert.equal(ledgerAdmitsBlock(ledger, { ...blocks[1], stateVec: '[1,2,3,4,5,6,7,99]' }), true,
    'the volatile paragraph-tail locals stay excluded, as for the structural witness');
  assert.equal(ledgerAdmitsBlock(ledger, { id: 'gamma', hash: 'x', galleyHash: 'y', stateVec }), false, 'unknown block');
  assert.equal(ledgerAdmitsBlock(null, blocks[0]), false);
});

test('the plan accepts a joined base on an unbroken lineage and refuses it after a gap', () => {
  const galley = (text) => ({ items: [
    { k: 'box', w: 100, h: 8, d: 2, runs: [{ t: text, x: 0, w: 60, s: 10, f: 'body', dy: 0 }] },
  ], floats: [], events: [], labels: [], refs: [], toclines: [] });
  const stateVec = '[1,2,3,4,5,6,7,8]';
  const make = (id, text) => ({
    id, hash: `h-${id}`, galleyHash: `g-${id}`, start: 0, end: text.length, text, stateVec,
    sourceStart: { line: 5, column: 1 }, sourceEnd: { line: 5, column: text.length + 1 },
    fidelity: { level: 'safe-glyph' }, needsRender: false,
    editRegions: [{ kind: 'text', contentStart: 0, contentEnd: text.length }],
    galley: galley(text),
  });
  const domFor = (id) => ({ id, span: { start: 0, end: 10 }, source: { start: 0, end: 10 } });
  const certificate = { id: 7, rev: 10, inputEpoch: 4, pdfHash: 'pdf-a', synctexHash: 'sync-a' };
  const beta = make('beta', 'Betaprose');
  const edit = singlePlainTextDelta('Betaprose', 'BetaproseZ');
  const joinedBase = captureCanonicalAnchorBase({ blocks: [beta], domBlocks: [domFor('beta')], edit, certificate });
  assert.ok(joinedBase, 'the untouched block yields a base witness against the same generation');
  const report = (srcRev) => ({
    mode: 'structured', previewPolicy: 'canonical-anchor', srcRev,
    canonical: { id: 7, rev: 10, pageCount: 316 }, stats: { pageCount: 134 },
    dirtySourceNodes: ['src-beta'],
    patches: [{ type: 'replace-page', page: 60, displayList: { commands: [
      { op: 'glyphs', src: 'beta', line: 0, x: 72, y: 600, w: 60, gh: 8, gd: 2, size: 10, text: 'BetaproseZ' },
    ] } }],
  });
  const current = make('beta', 'BetaproseZ');
  const lineage = (lastSrcRev) => ({
    blockId: 'alpha', baseGeneration: 7, baseRev: 10, lastSrcRev,
    baseSnapshot: { blockId: 'alpha' }, changedLines: [0],
    blocks: new Map([['alpha', { baseSnapshot: { blockId: 'alpha' }, changedLines: [0], pages: null }]]),
  });
  // alpha was anchored at rev 11; beta joins at rev 12
  const joined = planTerminalCanonicalAnchor({
    blocks: [current], domBlocks: [domFor('beta')], report: report(12), geometry: { textheight: 680 },
    edit, baseSnapshot: joinedBase, lineage: lineage(11), inputEpoch: 5,
  });
  assert.ok(joined, 'a second block anchors on the same base through the ledger-verified witness');
  assert.equal(joined.joinedBase, true);
  assert.equal(joined.baseSnapshot, joinedBase);
  // a gap in the chain (rev 11 was not anchored) is not a lineage
  const gap = {};
  assert.equal(planTerminalCanonicalAnchor({
    blocks: [current], domBlocks: [domFor('beta')], report: report(13), geometry: { textheight: 680 },
    edit, baseSnapshot: joinedBase, lineage: lineage(11), inputEpoch: 5, diagnostics: gap,
  }), null);
  assert.equal(gap.reason, 'base-generation');
  // without a fresh witness for the joining block there is nothing to prove against
  const missing = {};
  assert.equal(planTerminalCanonicalAnchor({
    blocks: [current], domBlocks: [domFor('beta')], report: report(12), geometry: { textheight: 680 },
    edit, baseSnapshot: null, lineage: lineage(11), inputEpoch: 5, diagnostics: missing,
  }), null);
  assert.equal(missing.reason, 'base-generation');
});

test('a cumulative patch carries every block of the lineage and refuses conflicts', () => {
  const box = (left, top) => ({ left, top, right: left + 100, bottom: top + 12 });
  const own = {
    status: 'ready', blockId: 'beta', srcRev: 12, baseGeneration: 7, baseRev: 10, visualCut: false,
    changedLines: [0], authoritative: false, publishWithinMs: 850, clientEditAtEpochMs: null,
    pages: [{ page: 60, masks: [box(72, 600)], commands: [{ op: 'glyphs', text: 'Z' }] }],
    page: 60, mask: box(72, 600), commands: [{ op: 'glyphs', text: 'Z' }],
  };
  const alphaPages = [{ page: 12, masks: [box(72, 100)], commands: [{ op: 'glyphs', text: 'A' }] }];
  const merged = mergeCumulativeAnchorPatch(own, [{ blockId: 'alpha', pages: alphaPages, visualCut: false }]);
  assert.deepEqual(merged.blockIds, ['beta', 'alpha']);
  assert.deepEqual(merged.pages.map((page) => page.page), [12, 60]);
  assert.equal(merged.page, undefined, 'the single-line transitional fields are dropped');
  assert.equal(merged.blockId, 'beta', 'the edited block stays the patch owner');
  // same page, disjoint masks: both deltas share the page
  const samePage = mergeCumulativeAnchorPatch(own, [{ blockId: 'alpha', pages: [{ page: 60, masks: [box(72, 300)], commands: [] }], visualCut: false }]);
  assert.equal(samePage.pages.length, 1);
  assert.equal(samePage.pages[0].masks.length, 2);
  // overlapping masks from two blocks cannot compose one page
  assert.equal(mergeCumulativeAnchorPatch(own, [{ blockId: 'alpha', pages: [{ page: 60, masks: [box(80, 605)], commands: [] }], visualCut: false }]), null);
  // an exact-frame page joins a VisualCut lineage with an empty raster ring
  const alphaCut = [{ page: 12, masks: [box(72, 100)], baseMasks: [box(72, 100)], commands: [] }];
  const promoted = mergeCumulativeAnchorPatch(own, [{ blockId: 'alpha', pages: alphaCut, visualCut: true }]);
  assert.equal(promoted.visualCut, true, 'the merged patch travels as a VisualCut event');
  assert.deepEqual(promoted.pages.find((page) => page.page === 60).baseMasks, [box(72, 600)],
    'the exact page gets baseMask = mask');
  assert.deepEqual(promoted.pages.find((page) => page.page === 12).baseMasks, [box(72, 100)]);
  // a VisualCut page without its base mask cannot be promoted
  assert.equal(mergeCumulativeAnchorPatch(own, [{ blockId: 'alpha', pages: alphaPages, visualCut: true }]), null);
  // nothing to merge keeps the patch untouched
  assert.equal(mergeCumulativeAnchorPatch(own, []), own);
});


for (const [what, packages, typed] of [
  ['a box', ['\\usepackage{tikz}'],
    '\\begin{tikzpicture}\\draw[fill=blue!10] (0,0) rectangle (9,2); \\node[text width=8cm] at (4.5,1) {Typed label TEXT};\\end{tikzpicture}'],
  ['a paragraph with inline math', [],
    'A paragraph with $\\int_0^1 x^2\\,dx = \\frac{1}{3}$ inline, whose Typed label TEXT grows.'],
]) test(`${what} typed into continuously keeps showing its last exact generation while the newer text renders (tex64-internal #103)`, opts, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-held-exact-'));
  const e = new CheckpointEngine({ workDir: path.join(root, 'work') });
  const doc = [
    '\\documentclass{article}', ...packages, '\\begin{document}',
    'Opening paragraph before the drawing.', '',
    typed, '',
    'Closing paragraph after the drawing.', '',
    '\\end{document}', '',
  ].join('\n');
  try {
    await e.open(doc);
    await e.renderTask.catch(() => {});
    const box = () => e.blocks.find((b) => b.text.includes('Typed label'));
    assert.ok(box()?.needsRender, 'the block needs exact pixels');
    assert.equal(e.chunks.get(box().id)?.forGalley, box().galleyHash, 'painted before the burst');
    // a burst: keystrokes 120 ms apart, each typed while the last renders
    let held = 0;
    let blocked = 0;
    const seen = (patches) => {
      const id = box().id;
      const cmds = patches.flatMap((patch) => patch.displayList?.commands ?? []).filter((c) => c.src === id);
      if (cmds.some((c) => c.op === 'pending-exact' || (c.op === 'chunk' && c.st))) blocked++;
      else if (cmds.some((c) => c.op === 'chunk') && e.chunks.get(id)?.forGalley !== box().galleyHash) held++;
    };
    // the landed pixels of an earlier keystroke reach the page between updates
    e.onAsyncPatches = ({ patches }) => seen(patches);
    for (let k = 0; k < 24; k++) {
      const at = e.getSource().indexOf('label TEXT') + 'label TEXT'.length + k;
      const report = await e.edit(at, at, String.fromCharCode(97 + (k % 26)));
      seen(report.patches);
      await new Promise((r) => setTimeout(r, 120));
    }
    e.onAsyncPatches = null;
    assert.ok(held > 0, `the page laid the box out from a painted earlier generation (held ${held}, blocked ${blocked})`);
    assert.equal(blocked, 0, 'no keystroke page was left waiting on the box');
    // once typing stops the current text gets its own pixels, and the history goes
    await e.renderTask.catch(() => {});
    const until = Date.now() + 20_000;
    while (Date.now() < until && e.chunks.get(box().id)?.forGalley !== box().galleyHash) await new Promise((r) => setTimeout(r, 50));
    assert.equal(e.chunks.get(box().id)?.forGalley, box().galleyHash, 'the final text has its own pixels');
  } finally {
    await e.close();
    rmSync(root, { recursive: true, force: true });
  }
});
