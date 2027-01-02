import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkpointBudgetFor, checkpointKeepSet, nextTypesetCost, gridMissingBoundaries } from '../engine/checkpoint/checkpoint-selection.js';
import {
  checkpointIndicesForPeers,
  distinctCheckpointPeerCount,
  enforceCheckpointCap,
  retireOffGrid,
  sharedCheckpointBudget,
} from '../engine/checkpoint/checkpoint-retirement.js';
import { nextEditHold } from '../engine/checkpoint/update-helpers.js';
import { ShippingChain } from '../engine/checkpoint/shipping.js';
import { editElsewhereThanWalk, walkKillPaysOff } from '../engine/checkpoint/walk-preemption.js';

test('measured-cost checkpoint selection brackets unknown expensive blocks', () => {
  const blocks = Array.from({ length: 51 }, () => ({ typesetCostMs: 2 }));
  blocks[10].typesetCostMs = 500;
  blocks[24].typesetCostMs = 650;
  blocks[36].typesetCostMs = 4300;
  const keep = checkpointKeepSet(blocks, 8);
  assert.equal(keep.size, 8);
  assert.equal(keep.has(24), true, 'input boundary for a heavy graphical block');
  assert.equal(keep.has(25), true, 'ordinary prose after the graphical block skips it');
  assert.equal(keep.has(36), true, 'input boundary for a repeated user macro');
  assert.equal(keep.has(37), true, 'ordinary prose after the repeated macro skips it');
  assert.equal(keep.has(10), true, 'the third expensive block retains its input boundary');
  assert.equal(keep.has(11), true, 'the third expensive block retains its output boundary');
  assert.equal(keep.has(50), true, 'the final block keeps its own input boundary');
});

test('tail coverage is stable while measured costs are still arriving', () => {
  const blocks = Array.from({ length: 25 }, () => ({}));
  const early = checkpointKeepSet(blocks, 8);
  for (let i = 0; i < blocks.length; i++) blocks[i].typesetCostMs = i < 4 ? 20 - i : 2;
  const measured = checkpointKeepSet(blocks, 8);

  assert.equal(early.size, 8);
  assert.equal(measured.size, 8);
  assert.equal(early.has(24), true);
  assert.equal(measured.has(24), true);
  for (const limit of [1, 2, 3]) {
    const keep = checkpointKeepSet(blocks, limit);
    assert.equal(keep.size, limit, `budget ${limit} remains hard`);
    if (limit > 1) assert.equal(keep.has(24), true);
  }
});

test('tail coverage has explicit priority when the budget cannot keep every hot bracket', () => {
  const constrained = Array.from({ length: 10 }, () => ({ typesetCostMs: 1 }));
  constrained[4].typesetCostMs = 100;
  assert.deepEqual([...checkpointKeepSet(constrained, 2)].sort((a, b) => a - b), [0, 9]);
  assert.deepEqual([...checkpointKeepSet(constrained, 3)].sort((a, b) => a - b), [0, 4, 9]);

  const rootHeavy = Array.from({ length: 30 }, () => ({ typesetCostMs: 1 }));
  rootHeavy[0].typesetCostMs = 5000;
  rootHeavy[5].typesetCostMs = 4000;
  rootHeavy[10].typesetCostMs = 3000;
  rootHeavy[20].typesetCostMs = 2000;
  assert.deepEqual(
    [...checkpointKeepSet(rootHeavy, 8)].sort((a, b) => a - b),
    [0, 1, 5, 6, 10, 11, 20, 29]
  );
});

test('small documents retain every available boundary', () => {
  assert.deepEqual(
    [...checkpointKeepSet([{ typesetCostMs: 10 }, { typesetCostMs: 20 }], 8)],
    [0, 1, 2]
  );
});

test('terminal page flushes retain the last visible page and its exact neighbors', () => {
  const blocks = [
    ...Array.from({ length: 210 }, () => ({ text: 'Ordinary text.', typesetCostMs: 2 })),
    { text: 'Earlier page.\\newpage % page boundary', typesetCostMs: 2 },
    { text: '\\section{Last page}', typesetCostMs: 2 },
    { text: '\\par\\medskip', typesetCostMs: 2 },
    { text: '\\begin{tcolorbox}Editable body.\\end{tcolorbox}', typesetCostMs: 2 },
    { text: '\\par\\medskip % input boundary', typesetCostMs: 2 },
    { text: '\\clearpage', typesetCostMs: 2 },
  ];
  const keep = checkpointKeepSet(blocks, 8);
  assert.equal(keep.size, 8);
  assert.ok(keep.has(211), 'the final heading and box share a nearby replay frontier');
  assert.ok(!keep.has(215), 'a flush after all visible ink does not consume the tail slot');
});

test('tail coverage keeps the continuation after a column switch when replay costs vary', () => {
  const sources = ['\\onecolumn\nFull-width prose.', '\\twocolumn\nColumn prose.', 'Middle prose.', 'Last prose.'];
  for (const costs of [[63, 32, 32, 31], [76, 13, 18, 8]]) {
    const blocks = sources.map((source, index) => ({ text: source, typesetCostMs: costs[index] }));
    const keep = checkpointKeepSet(blocks, 3);
    assert.deepEqual([...keep].sort((a, b) => a - b), [0, 2, 3]);
  }
});

test('ordinary JOB timing variation keeps the same coverage boundaries', () => {
  const sources = Array.from({ length: 162 }, (_, index) =>
    `Paragraph ${index}.${index % 4 === 3 ? '\\newpage' : ''}`);
  const keep = (extra, measured) => [...checkpointKeepSet(sources.map((text, index) => ({
    text,
    ...(index < measured ? { typesetCostMs: index < 4 ? 24 : 8 + (index > 48 && index < 92 ? extra : 0) } : {}),
  })), 4)];
  const planned = keep(0, 0);
  for (const measured of [43, 81, 108, sources.length]) {
    assert.deepEqual(keep(0, measured), planned);
    assert.deepEqual(keep(4, measured), planned);
  }
});

test('ordinary blocks retain coverage instead of spending every slot on similar early costs', () => {
  for (const measuredCount of [8, 224]) {
    const blocks = Array.from({ length: 224 }, (_, index) =>
      index < measuredCount ? { typesetCostMs: index < 3 ? 30 : 20 } : {});
    const keep = [...checkpointKeepSet(blocks, 8)].sort((a, b) => a - b);
    assert.equal(keep.length, 8);
    const gaps = keep.slice(1).map((boundary, index) => boundary - keep[index]);
    assert.ok(Math.max(...gaps) <= 50, `measured ${measuredCount}: coverage ${keep.join(',')}`);
  }
});


test('unmaterialized cost boundaries retain available checkpoints until replacements arrive', () => {
  const checkpoints = new Map();
  const retired = [];
  const peer = index => ({ send: message => {
    assert.equal(message, 'DIE\n');
    retired.push(index);
  } });
  for (let index = 0; index <= 8; index++) checkpoints.set(index, peer(index));
  const state = { checkpoints, keep: new Set([0, 25, 50, 75, 100, 125, 150, 175]),
    editHold: [], renderHold: new Map(), dyingPids: new Set() };
  retireOffGrid({ ...state, idx: 7 });
  assert.ok(checkpoints.has(7), 'an available fallback survives a desired frontier that does not exist');
  enforceCheckpointCap(state);
  assert.equal(checkpoints.size, 8);
  checkpoints.set(25, peer(25));
  enforceCheckpointCap(state);
  assert.equal(checkpoints.size, 8);
  assert.ok(checkpoints.has(0));
  assert.ok(checkpoints.has(25));
  assert.equal(retired.length, 2);
});

test('temporary edit and render owners do not displace distant coverage frontiers', () => {
  for (const owner of ['edit', 'render']) {
    const retired = [];
    const checkpoints = new Map([0, 1, 26, 54, 90, 124, 155, 188, 219, 221, 222]
      .map(index => [index, { send: () => retired.push(index) }]));
    const pins = [1, 221, 222];
    const state = { checkpoints, keep: new Set([0, 12, 44, 78, 113, 149, 185, 219]),
      editHold: owner === 'edit' ? pins : [],
      renderHold: new Map(owner === 'render' ? pins.map(index => [index, `b${index}`]) : []),
      dyingPids: new Set() };
    retireOffGrid({ ...state, idx: 26 });
    enforceCheckpointCap(state);
    assert.ok(checkpoints.has(26), `${owner} pins must not force the next cold edit back to root`);
    assert.equal(checkpoints.size, state.keep.size + pins.length);
    assert.deepEqual(retired, []);
  }
});

test('shared budget reclaims resident coverage before reducing shipping locality', () => {
  const peers = Array.from({ length: 16 }, (_, index) => ({ pid: index + 1, send() {} }));
  const checkpoints = new Map(peers.map((peer, index) => [index, peer]));
  const budget = sharedCheckpointBudget({
    maxCheckpoints: 8,
    checkpoints,
    shippingEnabled: true,
  });
  assert.equal(budget.residentLimit, 12);
  assert.equal(budget.shippingLimit, 1, 'an unreclaimed resident tree safely shrinks shipping to its root');

  const retired = [];
  for (const [index, peer] of checkpoints) peer.send = () => retired.push(index);
  enforceCheckpointCap({
    checkpoints,
    keep: new Set([0, 2, 4, 6, 8, 10, 12, 15]),
    editHold: [14, 15],
    renderHold: new Map([[13, 'math']]),
    activeHold: [12],
    maxPeers: budget.residentLimit,
    dyingPids: new Set(),
  });
  assert.equal(distinctCheckpointPeerCount(checkpoints), 10,
    'mandatory peers already at desired boundaries also satisfy that coverage');
  assert.ok(checkpoints.has(0));
  assert.ok(checkpoints.has(12));
  assert.ok(checkpoints.has(13));
  assert.ok(checkpoints.has(14));
  assert.ok(checkpoints.has(15));
  assert.equal(retired.length, 6);
  // ten resident peers and the feeder of sixteen: the chain has the rest
  assert.equal(sharedCheckpointBudget({
    maxCheckpoints: 8,
    checkpoints,
    shippingEnabled: true,
  }).shippingLimit, 5);
  // a resident layer at its limit leaves the chain the three it stands on
  const full = new Map(Array.from({ length: 12 }, (_, index) => [index, { pid: 300 + index, send() {} }]));
  assert.equal(sharedCheckpointBudget({ maxCheckpoints: 8, checkpoints: full, shippingEnabled: true }).shippingLimit, 3);
});

test('mandatory root, job input, and continuation consume capacity outside the coverage plan', () => {
  const checkpoints = new Map(Array.from({ length: 11 }, (_, index) => [index, {
    pid: 200 + index,
    send() {},
  }]));
  enforceCheckpointCap({
    checkpoints,
    keep: new Set([1, 2, 3, 4, 5, 6, 7, 8]),
    editHold: [0, 9, 10],
    coveragePins: [],
    renderHold: new Map(),
    maxPeers: 6,
    dyingPids: new Set(),
  });
  assert.equal(distinctCheckpointPeerCount(checkpoints), 6);
  assert.ok(checkpoints.has(0), 'root is mandatory even outside the measured skeleton');
  assert.ok(checkpoints.has(9), 'current JOB input is mandatory');
  assert.ok(checkpoints.has(10), 'generated continuation is mandatory');
  assert.deepEqual([...checkpoints.keys()].filter(index => index > 0 && index < 9), [1, 2, 3]);
});

test('shared budget counts peer aliases once and reserves unmaterialized resident forks', () => {
  const root = { pid: 101, send() {} };
  const next = { pid: 102, send() {} };
  const checkpoints = new Map([[0, root], [1, root], [2, next]]);
  const activeResidentRenders = new Map([['rr@1', { peer: next, index: 2 }]]);
  const pending = sharedCheckpointBudget({
    maxCheckpoints: 8,
    checkpoints,
    shippingEnabled: true,
    currentJob: { ckptIdx: 3, pid: 103 },
    activeResidentRenders,
  });
  assert.equal(distinctCheckpointPeerCount(checkpoints), 2);
  assert.equal(pending.residentReservations, 2);
  assert.equal(pending.residentLimit, 10);
  assert.equal(pending.shippingLimit, 11, 'what two resident peers, two reservations and the feeder leave of sixteen');

  checkpoints.set(3, { pid: 103, send() {} });
  const materialized = sharedCheckpointBudget({
    maxCheckpoints: 8,
    checkpoints,
    shippingEnabled: true,
    currentJob: { ckptIdx: 3, pid: 103 },
    activeResidentRenders,
  });
  assert.equal(materialized.residentReservations, 1, 'the same JOB child is not counted twice after CKPT');

  const small = sharedCheckpointBudget({
    maxCheckpoints: 2,
    checkpoints: new Map([[0, root]]),
    shippingEnabled: true,
  });
  assert.deepEqual(
    { residentLimit: small.residentLimit, shippingLimit: small.shippingLimit },
    { residentLimit: 1, shippingLimit: 2 },
    'small budgets retain both roots and spend only the remaining shipping checkpoint slot'
  );

  let deaths = 0;
  root.send = () => deaths++;
  retireOffGrid({
    idx: 1,
    keep: new Set([2]),
    checkpoints,
    editHold: [],
    renderHold: new Map(),
    block: null,
    dyingPids: new Set(),
  });
  assert.equal(deaths, 1);
  assert.equal(checkpoints.has(0), false);
  assert.equal(checkpoints.has(1), false);
});

test('an active render follows its peer when an edit rekeys the checkpoint boundary', () => {
  const owner = { pid: 301, send() {} };
  const other = { pid: 302, send() {} };
  const checkpoints = new Map([[3, other], [7, owner]]);
  const active = new Map([['rr@1', { peer: owner, index: 4 }]]);
  const indices = checkpointIndicesForPeers(
    checkpoints,
    [...active.values()].map(item => item.peer)
  );
  assert.deepEqual(indices, [7]);

  enforceCheckpointCap({
    checkpoints,
    keep: new Set([3]),
    editHold: [],
    renderHold: new Map(),
    activeHold: indices,
    maxPeers: 1,
    dyingPids: new Set(),
  });
  assert.deepEqual([...checkpoints.keys()], [7], 'the current owner peer wins over its stale index');
});

test('shipping keeps root, certified base, then the local frontier as its budget shrinks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-shipping-budget-'));
  let limit = 3;
  const chain = new ShippingChain({ workDir: dir, checkpointBudget: () => limit });
  const retired = [];
  const peer = page => ({ alive: true, pid: 0, send: () => retired.push(page) });
  try {
    chain.wavePrefixPage = 5;
    for (const page of [0, 4, 5, 8, 9]) chain.checkpoints.set(page, peer(page));
    chain.trimCheckpoints();
    assert.deepEqual([...chain.checkpoints.keys()], [0, 5, 9]);
    assert.deepEqual(retired.sort((a, b) => a - b), [4, 8]);

    limit = 2;
    chain.trimCheckpoints();
    assert.deepEqual([...chain.checkpoints.keys()], [0, 5], 'the old base survives before the frontier');

    const rootPeer = chain.checkpoints.get(0);
    chain.checkpoints.set(1, rootPeer);
    assert.equal(chain.info().checkpointCount, 2, 'two indices for one process consume one logical slot');
    limit = 1;
    chain.trimCheckpoints();
    assert.deepEqual([...chain.checkpoints.keys()].sort((a, b) => a - b), [0, 1, 5],
      'root aliases and the certified base survive a transient one-slot allowance');
    assert.equal(chain.info().checkpointCount, 2);
  } finally {
    await chain.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the resident budget scales with the document up to the ceiling', () => {
  // a short note keeps every boundary
  assert.equal(checkpointBudgetFor(10, { ceiling: 32 }), 11);
  // ~20 pages: still every boundary while the ceiling allows
  assert.equal(checkpointBudgetFor(31, { ceiling: 32 }), 32);
  assert.equal(checkpointBudgetFor(40, { ceiling: 32 }), 32);
  // a 316-page book: the host ceiling is the memory knob
  assert.equal(checkpointBudgetFor(640, { ceiling: 32 }), 32);
  assert.equal(checkpointBudgetFor(640, { ceiling: 64 }), 64);
  assert.equal(checkpointBudgetFor(640, { ceiling: 2 }), 2);
  assert.equal(checkpointBudgetFor(0, { ceiling: 8 }), 1);
  // Once canonical proves the physical size, one coverage slot per page and
  // the root are enough; the page bound never increases the block budget.
  assert.equal(checkpointBudgetFor(15, { ceiling: 12, pageCount: 3 }), 4);
  assert.equal(checkpointBudgetFor(24, { ceiling: 12, pageCount: 5 }), 6);
  assert.equal(checkpointBudgetFor(5, { ceiling: 12, pageCount: 30 }), 6);
  assert.equal(checkpointBudgetFor(640, { ceiling: 12, pageCount: 316 }), 12);
});

test('a larger budget spreads coverage over the whole document instead of bracketing every hot block', () => {
  // a jlreq-like book: prose with a boxed exercise every few blocks
  const blocks = Array.from({ length: 640 }, (_, index) => ({ typesetCostMs: index % 7 === 3 ? 400 : 120 }));
  for (const limit of [12, 16, 32]) {
    const keep = [...checkpointKeepSet(blocks, limit)].sort((a, b) => a - b);
    assert.equal(keep.length, limit);
    const gaps = keep.slice(1).map((boundary, index) => boundary - keep[index]);
    gaps.push(640 - keep.at(-1));
    const bound = Math.ceil(640 / (limit / 2)) + 8;
    assert.ok(Math.max(...gaps) <= bound, `limit ${limit}: widest gap ${Math.max(...gaps)} > ${bound} (${keep.join(',')})`);
  }
});

test('the skeleton cost of a block is its minimum sample: slow outliers change nothing', () => {
  assert.equal(nextTypesetCost(0, 180), 180, 'first sample is stored');
  assert.equal(nextTypesetCost(undefined, 180), 180);
  assert.equal(nextTypesetCost(180, 6700), null, 'a swap or fork stall is not a cost');
  assert.equal(nextTypesetCost(180, 180), null);
  assert.equal(nextTypesetCost(180, 120), 120, 'a cheaper sample refines the estimate');
  assert.equal(nextTypesetCost(180, NaN), null);
  assert.equal(nextTypesetCost(180, -1), null);
});

test('the grid pass only chases boundaries whose nearest resident replay is a real share of a segment', () => {
  const blocks = Array.from({ length: 120 }, (_, i) => ({ id: 'b' + i, typesetCostMs: i === 60 ? 3000 : 100 }));
  const keep = new Set([0, 30, 60, 61, 90, 119]);
  const held = (ids) => new Map(ids.map((idx) => [idx, { pid: idx }]));
  // every boundary held: nothing to do
  assert.deepEqual(gridMissingBoundaries(blocks, keep, held([0, 30, 60, 61, 90, 119]), 6), []);
  // one block of drift (100 ms against a ~2.4 s segment) is served by the neighbour, on either side
  assert.deepEqual(gridMissingBoundaries(blocks, keep, held([0, 29, 60, 61, 89, 119]), 6), []);
  assert.deepEqual(gridMissingBoundaries(blocks, keep, held([0, 32, 60, 61, 92, 119]), 6), []);
  // the output boundary of the hot block is not served by its input boundary
  assert.deepEqual(gridMissingBoundaries(blocks, keep, held([0, 30, 60, 90, 119]), 6), [61]);
  // a boundary far from any resident one is missing; root and the end never are
  assert.deepEqual(gridMissingBoundaries(blocks, new Set([0, 30, 90, 120]), held([0, 90]), 4), [30]);
});

test('an edit pre-empts a background walk mid-block only when it changes other files', () => {
  const root = '/doc/main.tex';
  const ch1 = '/doc/content/ch01.tex';
  const ch2 = '/doc/content/ch02.tex';
  const blocks = [{ file: null }, { file: ch1 }, { file: ch1 }, { file: ch2 }];
  const at = (target, args) => editElsewhereThanWalk({ blocks, target, rootFile: root, ...args });
  // another chapter's overlay: the walk toward ch01 does nothing for it
  assert.equal(at(2, { projectInputChanges: { changed: [ch2], removed: [] } }), true);
  // the chapter the walk is heading for (continued typing there) waits for the boundary
  assert.equal(at(2, { projectInputChanges: { changed: [ch1], removed: [] } }), false);
  assert.equal(at(2, { projectInputChanges: { changed: [ch2, '/doc/content/../content/ch01.tex'], removed: [] } }), false);
  assert.equal(at(2, { projectInputChanges: { changed: [], removed: [ch1] } }), false);
  // a root edit is the root file's: far from a chapter, near a root block
  assert.equal(at(3, { editContext: { file: root } }), true);
  assert.equal(at(0, { editContext: { file: root } }), false);
  // unknown inputs, no walk, or nothing named: keep the boundary stop
  assert.equal(at(2, { projectInputChanges: { changed: [], removed: [], unknown: true } }), false);
  assert.equal(at(null, { projectInputChanges: { changed: [ch2], removed: [] } }), false);
  assert.equal(at(9, { projectInputChanges: { changed: [ch2], removed: [] } }), false);
  assert.equal(at(2, {}), false);
});

test('a walk step is killed for an edit only when its remaining time outweighs the replay lost', () => {
  // intrinsic costs; the replay runs at about twice that
  const blocks = [{ typesetCostMs: 10 }, { typesetCostMs: 10 }, { typesetCostMs: 400 }, { typesetCostMs: 50 }, {}];
  // a heavy step just started right after the walk's retained boundary: kill
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 2, jobElapsedMs: 100, retainedIdx: 2 }), true);
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 2, jobElapsedMs: 100, retainedIdx: 0 }), true);
  // a step that just left a retained boundary is cheap to redo, whatever
  // its (unknowable for a caret warm) remaining time
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 3, jobElapsedMs: 10, retainedIdx: 3 }), true);
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 4, jobElapsedMs: 10, retainedIdx: 4 }), true);
  // nearly done after a while, or a light block after a replay: wait for its boundary
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 2, jobElapsedMs: 700, retainedIdx: 2 }), false);
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 3, jobElapsedMs: 10, retainedIdx: 1 }), false);
  // a long replay since the last retained boundary (a warm that ran through
  // a pause) outweighs the step: keep it
  const long = [...Array.from({ length: 20 }, () => ({ typesetCostMs: 100 })), { typesetCostMs: 400 }];
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 50, retainedIdx: 0 }), false);
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 50, retainedIdx: 19 }), true);
  // a caret warm's step that already ran long: kill, whatever the replay behind it
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 400, retainedIdx: 0, warm: true }), true);
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 400, retainedIdx: 0 }), false);
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 50, retainedIdx: 0, warm: true }), false);
  // a step already running past twice its replay speed (a loaded machine):
  // its remaining time is unknown, kill (tex64-internal #103)
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 2, jobElapsedMs: 1600, retainedIdx: 0 }), true);
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 1700, retainedIdx: 19 }), true);
  // ... unless the replay behind it since its retained boundary is the larger loss
  assert.equal(walkKillPaysOff({ blocks: long, jobIdx: 20, jobElapsedMs: 1700, retainedIdx: 0 }), false);
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 3, jobElapsedMs: 250, retainedIdx: 1 }), false, 'a light step is not killed early');
  // an unknown cost after a replay, or no job: never
  assert.equal(walkKillPaysOff({ blocks, jobIdx: 4, jobElapsedMs: 10, retainedIdx: 2 }), false);
  assert.equal(walkKillPaysOff({ blocks, jobIdx: -1, jobElapsedMs: 10, retainedIdx: 0 }), false);
});


test('an edited block keeps its exact-render history only when it was edited in place (tex64-internal #103)', async () => {
  const { diffBlocks } = await import('../engine/segmenter.js');
  const history = new Map([['hA', { galley: { items: [] }, fidelity: null }]]);
  const block = (id, hash, text) => ({ id, hash, text, start: 0, end: text.length, galley: { items: [] }, galleyHash: 'h' + id,
    exactHistory: id === 'A' ? history : null });
  const seg = (hash, text) => ({ hash, text, start: 0, end: text.length });
  let n = 0;
  // A edited in place, B unchanged: A keeps what it painted
  const inPlace = diffBlocks([block('A', 'a', 'box'), block('B', 'b', 'para')], [seg('a2', 'box!'), seg('b', 'para')], () => ++n);
  assert.equal(inPlace.blocks[0].id, 'A');
  assert.equal(inPlace.blocks[0].exactHistory, history);
  // A and B merged into one block (a blank line removed): the held galley
  // would show the box without the paragraph
  const merged = diffBlocks([block('A', 'a', 'box'), block('B', 'b', 'para')], [seg('ab', 'box\npara')], () => ++n);
  assert.equal(merged.blocks.length, 1);
  assert.equal(merged.blocks[0].exactHistory, null);
  // A split in two: the held galley would show the paragraph twice
  const split = diffBlocks([block('A', 'a', 'box\npara')], [seg('a1', 'box'), seg('a2', 'para')], () => ++n);
  assert.equal(split.blocks[0].exactHistory, null);
});

test('a block of another file is a new block, not an edit of the one that stood in its place', async () => {
  const { diffBlocks } = await import('../engine/segmenter.js');
  const seg = (file, hash) => ({ file, hash, text: hash, start: 0, end: hash.length });
  let n = 0;
  const id = () => ++n;
  // Live keeps one chapter of a long book: a move empties one file and fills another
  const chapter = (name, count) => [seg(null, 'title'), ...Array.from({ length: count }, (_, i) => seg(name, `${name}${i}`))];
  const old = diffBlocks([], chapter('a.tex', 3), id).blocks;
  for (const b of old) Object.assign(b, { galley: { items: [] }, galleyHash: 'h' + b.id, exactHistory: new Map([['h', {}]]) });
  const moved = diffBlocks(old, chapter('b.tex', 3), id);
  assert.equal(moved.blocks[0], old[0]);
  for (const [i, b] of moved.blocks.entries()) {
    if (!i) continue;
    assert.notEqual(b.id, old[i].id);
    assert.equal(b.galley, undefined);
    assert.equal(b.exactHistory, undefined);
  }
  assert.deepEqual(moved.removed, old.slice(1).map((b) => b.id));
  assert.deepEqual(moved.added, moved.blocks.slice(1).map((b) => b.id));
  assert.deepEqual([...moved.dirty], moved.added);
  // the checkpoint before the chapter still stands before the chapter
  assert.deepEqual(moved.bounds.boundaryMap.get(1), { to: 1, exact: true });
  // typed into, a block of the same file keeps its id
  const typed = diffBlocks(moved.blocks, [seg(null, 'title'), seg('b.tex', 'b.tex0!'), seg('b.tex', 'b.tex1'), seg('b.tex', 'b.tex2')], id);
  assert.equal(typed.blocks[1].id, moved.blocks[1].id);
  assert.deepEqual(typed.removed, []);
});

test('the checkpoint budget stays inside the memory that is free for a heavy preamble', async () => {
  const { checkpointBudgetFor, memoryCheckpointCeiling } = await import('../engine/checkpoint/checkpoint-selection.js');
  const GiB = 2 ** 30;
  // a book whose preamble keeps 1 GB live: its grid has half of what is free
  // (the chain the other half), and 8 GB free carry three forks
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, heapFloorKb: 1_060_000, freeBytes: 8 * GiB }), 3);
  assert.equal(checkpointBudgetFor(3415, { ceiling: 48, heapFloorKb: 1_060_000, freeBytes: 32 * GiB }), 15);
  // the same book, the same ceiling: more when more is free, whatever the machine
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, heapFloorKb: 1_060_000, freeBytes: 12 * GiB }), 5);
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, heapFloorKb: 1_060_000, freeBytes: 2 * GiB }), 3);
  // ordinary documents keep the ceiling, and so does a heap not yet measured
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, heapFloorKb: 200_000, freeBytes: 8 * GiB }), 12);
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, freeBytes: 4 * GiB }), 12);
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12 }), 12);
  assert.equal(memoryCheckpointCeiling(0), Infinity);
  // with little free an ordinary document keeps fewer than its ceiling
  assert.equal(checkpointBudgetFor(3415, { ceiling: 12, heapFloorKb: 200_000, freeBytes: 2 * GiB }), 5);
  // the grid and the chain (as many again) never plan for more than is free
  for (const [heapKb, free] of [[1_060_000, 12], [200_000, 2], [600_000, 5], [150_000, 3]]) {
    const grid = checkpointBudgetFor(3415, { ceiling: 48, heapFloorKb: heapKb, freeBytes: free * GiB });
    if (grid > 3) assert.ok(2 * grid * heapKb * 1024 <= free * GiB, `${grid} of ${heapKb} KB twice in ${free} GB`);
  }
  // never below three: the root, one behind the caret and one ahead
  assert.equal(memoryCheckpointCeiling(8_000_000, { freeBytes: 2 * GiB }), 3);
  assert.equal(memoryCheckpointCeiling(200_000, { freeBytes: 0 }), 3);
  // where the system did not say how much is free: the least, never a guess
  for (const freeBytes of [null, undefined, NaN, -1, '4294967296']) {
    assert.equal(memoryCheckpointCeiling(200_000, { freeBytes }), 3, String(freeBytes));
    assert.equal(memoryCheckpointCeiling(200_000, { freeBytes, minimum: 0 }), 0, String(freeBytes));
  }
  // the share is of what is free
  assert.equal(memoryCheckpointCeiling(1024 * 1024, { freeBytes: 8 * GiB, fraction: 0.5 }), 4);
});

test('shipping preserves the resident grid and existing page coverage across what is free', () => {
  const GiB = 2 ** 30;
  // Full grid on a long document. The last three columns are the original
  // grid, the original chain and the new chain, excluding the feeder.
  for (const [heap, free, ceiling, resident, prior, shipping] of [
    [0.1, 8, 12, 12, 11, 11], [0.1, 16, 24, 24, 23, 23],
    [0.1, 32, 48, 48, 47, 47], [0.1, 64, 48, 48, 47, 47],
    [0.3, 8, 12, 12, 11, 11], [0.3, 16, 24, 24, 23, 23],
    [0.3, 32, 48, 48, 47, 47], [0.3, 64, 48, 48, 47, 47],
    [0.6, 8, 12, 6, 0, 5], [0.6, 16, 24, 13, 0, 12],
    [0.6, 32, 48, 26, 0, 25], [0.6, 64, 48, 48, 47, 47],
    [1.3, 8, 12, 3, 0, 1], [1.3, 16, 24, 6, 0, 5],
    [1.3, 32, 48, 12, 0, 11], [1.3, 64, 48, 24, 0, 23],
    // less free than the least grid takes: the grid stays, the chain keeps its root
    [1.3, 2.7, 12, 3, 0, 1], [1.3, 1.4, 12, 3, 0, 1], [0.6, 1, 12, 3, 0, 1],
  ]) {
    const options = { ceiling, heapFloorKb: heap * GiB / 1024, freeBytes: free * GiB, shippingEnabled: true };
    const maxCheckpoints = checkpointBudgetFor(10000, options);
    const checkpoints = new Map(Array.from({ length: maxCheckpoints }, (_, i) => [i, {}]));
    const budget = sharedCheckpointBudget({ ...options, maxCheckpoints, checkpoints });
    assert.deepEqual([maxCheckpoints, budget.shippingLimit], [resident, shipping], free + '/' + heap);
    assert.ok(budget.residentLimit >= resident);
    assert.ok(prior ? budget.shippingLimit === prior : budget.shippingLimit > 0);
    assert.ok(maxCheckpoints + budget.shippingLimit + 1 <= 2 * resident);
    assert.equal(budget.rootOnly, shipping === 1);
  }
});

test('the chain narrows with what is free before it stops', async () => {
  const { checkpointAllocation } = await import('../engine/checkpoint/checkpoint-selection.js');
  const GiB = 2 ** 30;
  const book = { ceiling: 12, heapFloorKb: 1.3 * GiB / 1024, shippingEnabled: true };
  const at = free => checkpointAllocation({ ...book, freeBytes: free == null ? free : free * GiB });
  // the grid's half has room for more than the least grid: the chain has its own checkpoints
  assert.deepEqual(at(10.5), { enabled: true, rootOnly: false, additional: true });
  // no more than the least grid, down to one copy of the document in all that is free: its root and feeder alone
  for (const free of [7.8, 5.2, 2.6, 2.2, 1.4]) assert.deepEqual(at(free), { enabled: true, rootOnly: true, additional: true }, String(free));
  // not one more copy of the document: none, and none where the system did not say
  for (const free of [1.29, 0.5, 0, null, undefined]) {
    assert.deepEqual(at(free), { enabled: false, rootOnly: true, additional: true }, String(free));
    const checkpoints = new Map([[0, {}], [1, {}], [2, {}]]);
    const budget = sharedCheckpointBudget({ ...book, freeBytes: free == null ? free : free * GiB, maxCheckpoints: 3, checkpoints });
    assert.equal(budget.shippingLimit, 0, String(free));
    assert.equal(budget.residentLimit, Infinity);
  }
  // an ordinary document is not bound by memory until little is free, and then narrows the same way
  const light = { ceiling: 8, heapFloorKb: 150 * 1024, shippingEnabled: true };
  assert.deepEqual(checkpointAllocation({ ...light, freeBytes: 4 * GiB }), { enabled: true, rootOnly: false, additional: false });
  assert.deepEqual(checkpointAllocation({ ...light, freeBytes: 2 * GiB }), { enabled: true, rootOnly: false, additional: true });
  assert.deepEqual(checkpointAllocation({ ...light, freeBytes: 0.5 * GiB }), { enabled: true, rootOnly: true, additional: true });
  assert.deepEqual(checkpointAllocation({ ...light, freeBytes: 0.1 * GiB }), { enabled: false, rootOnly: true, additional: true });
  // a heap not yet measured bounds nothing
  assert.deepEqual(checkpointAllocation({ ceiling: 8, shippingEnabled: true, freeBytes: null }), { enabled: true, rootOnly: false, additional: false });
});

test('a newly enabled chain yields slots to a pending JOB without shrinking the grid', () => {
  const options = { ceiling: 8, heapFloorKb: 1024, freeBytes: 8 * 1024 ** 2 };
  assert.equal(checkpointBudgetFor(100, options), 4, 'no chain');
  const checkpoints = new Map(Array.from({ length: 4 }, (_, i) => [i, {}]));
  const budget = sharedCheckpointBudget({ ...options, shippingEnabled: true,
    maxCheckpoints: 4, checkpoints, currentJob: {} });
  assert.equal(budget.residentLimit, 4);
  assert.equal(budget.shippingLimit, 2);
  assert.equal(budget.rootOnly, false);
});

test('a chain required for exact display keeps its existing checkpoints at the memory floor', () => {
  const opts = { ceiling: 12, freeBytes: 3 * 1024 ** 2, heapFloorKb: 1024,
    shippingEnabled: true, maxCheckpoints: 3, checkpoints: new Map([[0, {}], [1, {}], [2, {}]]) };
  const budget = sharedCheckpointBudget({ ...opts, shippingExact: true });
  assert.equal(budget.shippingLimit, 2);
  assert.equal(budget.rootOnly, false);
  // (not required: its root alone while one more copy fits, none below that)
  assert.equal(sharedCheckpointBudget({ ...opts, freeBytes: 2 * 1024 ** 2 }).shippingLimit, 1);
  assert.equal(sharedCheckpointBudget({ ...opts, freeBytes: 1024 ** 2 - 1 }).shippingLimit, 0);
  assert.equal(sharedCheckpointBudget({ ...opts, freeBytes: 1024 ** 2 - 1, shippingExact: true }).shippingLimit, 2);
  const cloneBound = sharedCheckpointBudget({ ...opts, liveHeapKb: 128 });
  assert.equal(cloneBound.shippingLimit, 2, 'a clone charge alone never disabled shipping');
  assert.equal(cloneBound.rootOnly, false);
});

test('two shipping slots keep the local frontier in preference to the last page', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-two-slot-'));
  const chain = new ShippingChain({ workDir: dir, checkpointBudget: () => 2 });
  try {
    for (const page of [0, 4, 7, 8]) chain.checkpoints.set(page, { alive: true, send() {} });
    chain.frontier = { page: 7, state: 'ready' };
    chain.trimCheckpoints();
    assert.deepEqual(chain.info().checkpointPages, [0, 7]);
  } finally {
    await chain.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an edit pins the blocks its page waits for nearest first, not in document order', () => {
  const blocks = Array.from({ length: 60 }, (_, i) => ({ id: `b${i}` }));
  // two pages before the edited block are tied to its page and owe their pixels as well
  const tied = Array.from({ length: 18 }, (_, i) => `b${14 + i}`).filter(id => id !== 'b30');
  const pins = nextEditHold(30, new Set(['b30']), blocks, [3, 4], tied);
  assert.deepEqual(pins.slice(0, 2), [30, 31], 'the edited block, and the boundary behind it');
  for (const idx of [28, 29]) assert.ok(pins.includes(idx), `the box ${30 - idx} before it on the same page`);
  assert.ok(pins.every(idx => idx >= 24), 'none far before it');
  assert.equal(pins.length, 8, 'and no more of them than before');
  assert.deepEqual(nextEditHold(30, new Set(['b30']), blocks, [3, 4]), [30, 31, 3, 4], 'earlier loci fill what is left');
});
