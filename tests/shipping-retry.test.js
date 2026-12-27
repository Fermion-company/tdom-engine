import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  auxWithIncluded, includedAuxFiles, includedAuxOf, labelPageParts, pageNumberOutputsChange, pageWatchCandidates,
  paginationAuxChange,
} from '../engine/checkpoint/shipping-seeds.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  beginShippingAttempt,
  bootShipping,
  makeShippingChain,
  queueShipBoot,
  releaseHeldBaseline,
  settleShippingBaseline,
  shippingBaselineInFlight,
  shippingBootDelay,
  shippingInputState,
  shippingInputSnapshot,
  shipUpdate,
  usefulShippingCutoffMs,
} from '../engine/checkpoint/shipping-manager.js';

function retryState() {
  return {
    state: 'idle',
    nextAttemptId: 1,
    activeAttemptId: null,
    activeChainId: null,
    consecutiveFailures: 0,
    lastOutcome: 'none',
    lastFailureClass: null,
    lastFailureFingerprint: null,
    cooldownUntil: 0,
    lastCertifiedSnapshot: null,
    desiredSnapshot: null,
    recoveryReason: null,
  };
}

function fakeEngine(initial = 'alpha prose') {
  let source = initial;
  const workDir = mkdtempSync(path.join(tmpdir(), 'tdom-ship-retry-'));
  const engine = {
    workDir,
    docDir: workDir,
    overlayDir: null,
    file: 'main.tex',
    preHash: 'pre-1',
    srcRev: 1,
    shipSessionId: 'session-1',
    shipDocumentEpoch: 1,
    shipRetry: retryState(),
    shipBootTries: 0,
    shipStale: false,
    diagnostics: [],
    includes: new Map(),
    shippingIncludeTrace: [],
    checkpoints: new Map(),
    maxCheckpoints: 8,
    shipGenRev: new Map(),
    shipGenSnapshot: new Map(),
    shipDesiredInputSnapshot: null,
    store: { get: () => source },
    setSource(next) {
      source = next;
      this.srcRev++;
    },
  };
  return engine;
}

function attachChain(engine) {
  const chain = makeShippingChain(engine, () => {});
  engine.shipping = chain;
  return chain;
}

function begin(engine, chain) {
  return beginShippingAttempt(engine, chain, shippingInputSnapshot(engine));
}

function event(attempt, extra = {}) {
  return {
    ...attempt,
    chainId: attempt.chainId,
    baselineGeneration: 0,
    outcome: 'CERTIFIED',
    pdfCertificateId: `cert-${attempt.bootAttemptId}`,
    ...extra,
  };
}

async function cleanup(engine, ...chains) {
  for (const chain of chains) await chain.close().catch(() => {});
  rmSync(engine.workDir, { recursive: true, force: true });
}

test('fresh matching seeds wake the first physical-page boot already waiting on its timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = fakeEngine();
  let boots = 0;
  const boot = async () => { boots++; };
  try {
    engine.previewPolicy = 'canonical-anchor';
    engine.shipping = { done: true };
    engine.shipDesiredCanonicalId = 3;
    engine.canonical = { last: null, sourceMatches: () => true };
    queueShipBoot(engine, boot);
    t.mock.timers.tick(10);
    assert.equal(boots, 0);
    engine.canonical.last = { id: 3, rev: 0, seedFiles: { aux: 'seed' } };
    queueShipBoot(engine, boot);
    t.mock.timers.tick(10);
    assert.equal(boots, 0);
    engine.canonical.last.rev = engine.srcRev;
    queueShipBoot(engine, boot);
    t.mock.timers.tick(0);
    assert.equal(boots, 1);
    t.mock.timers.tick(800);
    assert.equal(boots, 1);
  } finally {
    await cleanup(engine);
  }
});

test('a certified physical chain waits for current pagination seeds before rebuilding immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = fakeEngine();
  const calls = [];
  const boot = async () => calls.push(engine.canonical.last.pageCount);
  try {
    engine.previewPolicy = 'canonical-anchor';
    engine.shipping = { done: true, baselinePages: 1, rootPeer: { alive: false } };
    engine.shipRetry.lastCertifiedSnapshot = 'old';
    engine.shipDesiredCanonicalId = 5;
    const seed = { id: 5, rev: engine.srcRev, seedFiles: { aux: 'seed' }, pageCount: 1, inputEpoch: 2 };
    engine.canonical = { inputEpoch: 2, last: seed, sourceMatches: () => true };
    queueShipBoot(engine, boot);
    t.mock.timers.tick(10);
    assert.deepEqual(calls, []);
    seed.pageCount = 2;
    seed.inputEpoch = 1;
    queueShipBoot(engine, boot);
    t.mock.timers.tick(10);
    assert.deepEqual(calls, []);
    seed.inputEpoch = 2;
    queueShipBoot(engine, boot);
    t.mock.timers.tick(0);
    assert.deepEqual(calls, [2]);
    t.mock.timers.tick(800);
    assert.deepEqual(calls, [2]);
  } finally {
    await cleanup(engine);
  }
});

test('a replay may seed numeric page references but never other label fields or commands', () => {
  const aux = (key, value, page, dest, total) =>
    `\\relax \n\\newlabel{${key}}{{${value}}{${page}}{}{${dest}}{}}\n\\gdef \\@abspage@last{${total}}\n`;
  const a = aux('last', 'iii', 1, 'page.last', 1);
  const b = aux('last', 'iii', 2, 'page.last', 2);
  assert.equal(paginationAuxChange(a, b, 1, 2), true);
  assert.equal(paginationAuxChange(b, a, 2, 1), true);
  for (const unsafe of [
    aux('other', 'iii', 2, 'page.last', 2),
    aux('last', 'iv', 2, 'page.last', 2),
    aux('last', 'iii', 2, 'other', 2),
    aux('last', 'iii', 'ii', 'page.last', 2),
    b.replace('\\relax', '\\par'),
    b + '\\relax\n',
  ]) assert.equal(paginationAuxChange(a, unsafe, 1, 2), false);
  assert.equal(paginationAuxChange(a, b, 1, 3), false);
});

test('a label line is cut at its page only when it is one label and nothing else', () => {
  const raw = String.raw;
  assert.deepEqual(labelPageParts(raw`\newlabel{eq:x}{{1}{12}{One \{a\}}{equation.1}{}}`),
    { name: 'eq:x', head: '1', page: '12', tail: raw`{One \{a\}}{equation.1}{}` });
  assert.deepEqual(labelPageParts(raw`\newlabel{my eq}{{2.1}{iv}}` + '\r'), { name: 'my eq', head: '2.1', page: 'iv', tail: '' });
  assert.deepEqual(labelPageParts(raw`\newlabel{eq:x@cref}{{[equation][1][]1}{[1][12][]12}{}{}{}}`),
    { name: 'eq:x@cref', head: '[equation][1][]1', page: '[1][12][]12', tail: '{}{}{}' });
  for (const [line, why] of [
    [raw`\newlabel{x}{{1}{2}}\newlabel{y}{{1}{2}}`, 'another command after it'],
    [raw`\newlabel{x}{{1}{2}} % note`, 'a comment'],
    [raw`\newlabel{x}{{1}{2}}{3}`, 'more after the record'],
    [raw`\newlabel{x}{{1}}`, 'no page'],
    [raw`\newlabel{x}{{1}{2}}}`, 'a brace too many'],
    [raw`\newlabel{x}{{1}{2}{open}`, 'not closed on this line'],
    [raw`\newlabel{a\b}{{1}{2}}`, 'a control sequence in the name'],
    [raw` \newlabel{x}{{1}{2}}`, 'not at the start of the line'],
    [raw`\bibcite{x}{{1}{2}}`, 'not a label'],
  ]) assert.equal(labelPageParts(line), null, why);
});

test('the labels a chain watches are those a line of their own defines, without cleveref\'s records', () => {
  const raw = String.raw;
  const aux = [
    raw`\relax `,
    raw`\@writefile{toc}{\contentsline {section}{\numberline {1}One}{1}{}\protected@file@percent }`,
    raw`\newlabel{sec:one}{{1}{1}{One}{section.1}{}}`,
    raw`\newlabel{sec:one@cref}{{[section][1][]1}{[1][1][]1}{}{}{}}`,
    raw`\newlabel{eq:x}{{1}{3}{One}{equation.1}{}}`,
    raw`\newlabel{eq:x}{{1}{9}{One}{equation.1}{}}`,
    raw`\newlabel{odd}{{1}{2}}\relax`,
    '',
  ].join('\n');
  assert.deepEqual(pageWatchCandidates(aux), ['sec:one', 'eq:x']);
  assert.deepEqual(pageWatchCandidates(undefined), []);
});

test('the .aux a chain reads is the job\'s with the files of \\include in place of their \\@input lines', (t) => {
  const raw = String.raw;
  const main = [
    raw`\relax `,
    raw`\@input{chapters/one.aux}`,
    raw`\@input{chapters/two.aux}`,
    raw`\@input{../outside.aux}`,
    raw`\@input{/abs/else.aux}`,
    raw`\gdef \@abspage@last{4}`,
    '',
  ].join('\n');
  const one = [raw`\relax `, raw`\newlabel{sec:one}{{1}{1}{One}{section.1}{}}`, raw`\@setckpt{chapters/one}{`, raw`\setcounter{page}{3}`, '}', ''].join('\n');
  const children = { 'chapters/one.aux': one };
  const included = new Set();
  const text = auxWithIncluded(main, (name) => children[name] ?? null, included);
  assert.deepEqual(text.split('\n'), [
    raw`\relax `,
    ...one.split('\n').slice(0, -1),
    raw`\@input{chapters/two.aux}`,
    raw`\@input{../outside.aux}`,
    raw`\@input{/abs/else.aux}`,
    raw`\gdef \@abspage@last{4}`,
    '',
  ], 'a child that is there stands for its line; one that is not, or lies outside the run\'s directory, keeps it');
  assert.deepEqual([...included], ['chapters/one.aux']);
  assert.deepEqual(pageWatchCandidates(text), ['sec:one'], 'the labels of a chapter are watched as the job\'s own are');
  assert.equal(auxWithIncluded(raw`\relax ` + '\n', () => assert.fail('nothing to read')), raw`\relax ` + '\n');

  assert.deepEqual(includedAuxFiles(raw`\include{chapters/one}
\include{ two }
\include{three.tex}
\include{../up}
\include{\name}
\includeonly{chapters/one}`), ['chapters/one.aux', 'two.aux', 'three.aux']);

  const dir = mkdtempSync(path.join(tmpdir(), 'tdom-included-aux-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'chapters'));
  writeFileSync(path.join(dir, 'chapters', 'one.aux'), one);
  assert.deepEqual(includedAuxOf(main, dir), children, 'the children a compile left beside its .aux');
});

test('a replay may seed the page numbers of labels and contents entries, and nothing else it wrote', () => {
  const aux = (title, number, page, labelPage) => [
    '\\relax ',
    `\\@writefile{toc}{\\contentsline {section}{\\numberline {${number}}${title}}{${page}}{section.${number}}\\protected@file@percent }`,
    `\\newlabel{eq:rate}{{${number}}{${labelPage}}{${title}}{equation.${number}}{}}`,
    '\\gdef \\@abspage@last{52}',
    '',
  ].join('\n');
  const toc = (title, number, page) =>
    `\\contentsline {section}{\\numberline {29}Before}{26}{section.29}%\n\\contentsline {section}{\\numberline {${number}}${title}}{${page}}{section.${number}}%\n`;
  const before = { aux: aux('Rates', 30, 27, 27), toc: toc('Rates', 30, 27) };
  assert.equal(pageNumberOutputsChange(before, { aux: aux('Rates', 30, 28, 28), toc: toc('Rates', 30, 28) }), true);
  assert.equal(pageNumberOutputsChange({ aux: before.aux }, { aux: aux('Rates', 30, 27, 28) }), true);
  assert.equal(pageNumberOutputsChange({ toc: '\\contentsline {section}{Old}{9}{}%\n' }, { toc: '\\contentsline {section}{Old}{10}{}%\n' }), true);
  for (const unsafe of [
    { aux: aux('Rates', 31, 28, 28), toc: toc('Rates', 30, 28) }, // a number
    { aux: aux('Costs', 30, 28, 28), toc: toc('Rates', 30, 28) }, // a title
    { aux: aux('Rates', 30, 28, 28), toc: toc('Rates', 30, 28) + '\\relax\n' }, // a line more
    { aux: aux('Rates', 30, 28, 28).replace('\\relax ', '\\par '), toc: toc('Rates', 30, 28) }, // a command
    { aux: aux('Rates', 30, 28, 28).replace('equation.30', 'equation.31'), toc: toc('Rates', 30, 28) }, // a link target
    { aux: aux('Rates', 30, 'ii', 28), toc: toc('Rates', 30, 28) }, // not a number
    { aux: aux('Rates', 30, 28, 28) }, // a file the other side does not name
    { aux: before.aux, toc: toc('Rates', 30, 28) }, // a file that did not change
  ]) assert.equal(pageNumberOutputsChange(before, unsafe), false);
  assert.equal(pageNumberOutputsChange({ out: 'a\n' }, { out: 'b\n' }), false, 'only the label and contents files');
  assert.equal(pageNumberOutputsChange({}, {}), false);
});

test('a replay refused for outputs it wrote re-bases the chain on the compile of that source', async () => {
  const engine = fakeEngine();
  let boots = 0;
  const noted = [];
  let announced = 0;
  const chain = makeShippingChain(engine, () => { boots++; });
  engine.shipping = chain;
  engine.previewPolicy = 'shipping-exact';
  engine.onShipRepaginated = () => { announced++; };
  // the compile of the revision has not landed when the replay ends
  engine.canonical = {
    inputEpoch: 4, sourceMatches: () => true,
    last: { id: 9, rev: engine.srcRev - 1, inputEpoch: 4, pageCount: 2, seedFiles: { aux: 'before' } },
    noteOutputsMoved: (rev, outputs) => { noted.push([rev, outputs]); },
    releaseAuthorityDeferral: () => {},
  };
  chain.baselinePages = 2;
  chain.acceptedSnapshotId = engine.shipDesiredInputSnapshot = 'current';
  engine.shipGenRev.set(chain.gen, engine.srcRev);
  engine.shipGenSnapshot.set(chain.gen, 'current');
  const outputs = { before: { aux: 'before' }, after: { aux: 'after' } };
  try {
    chain.onWaveOutcome({ gen: chain.gen, outcome: 'rejected', reason: 'output-manifest-changed', outputs });
    assert.deepEqual(noted, [[engine.srcRev, outputs]], 'the compile is told what the replay wrote');
    assert.equal(engine.shipOutputsMoved, true, 'and is the chain\'s next baseline when it lands');
    assert.equal(boots, 0);
    assert.equal(announced, 1, 'a viewer that shows exact pages alone asks for that compile');
    // the compile had landed before the replay ended (an undo restored its source)
    engine.canonical.last = { id: 10, rev: engine.srcRev, inputEpoch: 4, pageCount: 2, seedFiles: { aux: 'after' } };
    chain.onWaveOutcome({ gen: chain.gen, outcome: 'rejected', reason: 'output-manifest-changed' });
    assert.equal(engine.shipDesiredCanonicalId, 10);
    assert.equal(boots, 1);
    // a wave of a later replay: the chain's outputs stand for the text again
    engine.shipOutputsMoved = true;
    engine.onShipWave = () => {};
    chain.onWave({ gen: chain.gen, snapshotId: 'current', pages: [1] });
    assert.equal(engine.shipOutputsMoved, false);
  } finally {
    await cleanup(engine, chain);
  }
});

test('late shipping budget stays below the last canonical and has a hard cap', () => {
  assert.equal(usefulShippingCutoffMs(0), 700);
  assert.equal(usefulShippingCutoffMs(900), 700);
  assert.equal(usefulShippingCutoffMs(1500), 1000);
  assert.equal(usefulShippingCutoffMs(3000), 2500);
  assert.equal(usefulShippingCutoffMs(30_000), 3000);
});

test('a rejected current wave releases the canonical display fallback', async () => {
  const engine = fakeEngine();
  let released = 0;
  engine.canonical = {
    info: () => ({ ms: 3000 }),
    releaseAuthorityDeferral: () => { released++; },
  };
  const chain = attachChain(engine);
  engine.shipGenRev.set(chain.gen, engine.srcRev);
  try {
    chain.onWaveOutcome({ gen: chain.gen, outcome: 'rejected' });
    assert.equal(released, 1);
    chain.onWaveOutcome({ gen: chain.gen, outcome: 'published' });
    assert.equal(released, 1);
  } finally {
    await cleanup(engine, chain);
  }
});

test('a late page-count refusal reseeds from an undo that already restored the exact PDF', async () => {
  const engine = fakeEngine();
  let boots = 0;
  const chain = makeShippingChain(engine, () => { boots++; });
  engine.shipping = chain;
  engine.previewPolicy = 'canonical-anchor';
  engine.canonical = {
    inputEpoch: 4, sourceMatches: () => true,
    last: { id: 9, rev: engine.srcRev, inputEpoch: 4, pageCount: 1, seedFiles: { aux: 'restored' } },
  };
  chain.baselinePages = 2;
  chain.acceptedSnapshotId = engine.shipDesiredInputSnapshot = 'current';
  engine.shipGenRev.set(chain.gen, engine.srcRev);
  engine.shipGenSnapshot.set(chain.gen, 'previous');
  const rejected = { gen: chain.gen, outcome: 'rejected', reason: 'page-count-changed' };
  try {
    chain.onWaveOutcome(rejected);
    assert.equal(boots, 0, 'a stale snapshot cannot reset the current chain');
    engine.shipGenSnapshot.set(chain.gen, 'current');
    chain.onWaveOutcome(rejected);
    chain.onWaveOutcome(rejected);
    assert.equal(engine.shipDesiredCanonicalId, 9);
    assert.equal(boots, 1);
  } finally {
    await cleanup(engine, chain);
  }
});

test('boot start is neutral and a current certified baseline resets prior failures', async () => {
  const engine = fakeEngine();
  const chain = attachChain(engine);
  try {
    engine.shipRetry.consecutiveFailures = 2;
    engine.shipBootTries = 2;
    const attempt = begin(engine, chain);
    assert.equal(engine.shipRetry.consecutiveFailures, 2, 'starting is not a failure');
    assert.equal(settleShippingBaseline(engine, chain, event(attempt)).outcome, 'certified-current');
    assert.equal(engine.shipRetry.consecutiveFailures, 0);
    assert.equal(engine.shipBootTries, 0);
    assert.equal(engine.shipRetry.lastCertifiedSnapshot, attempt.snapshotId);
  } finally {
    await cleanup(engine, chain);
  }
});

test('duplicate certification is one-shot and cannot mutate later retry state', async () => {
  const engine = fakeEngine();
  const chain = attachChain(engine);
  try {
    const attempt = begin(engine, chain);
    assert.equal(settleShippingBaseline(engine, chain, event(attempt)).outcome, 'certified-current');
    engine.shipRetry.consecutiveFailures = 1;
    engine.shipBootTries = 1;
    assert.equal(settleShippingBaseline(engine, chain, event(attempt)).outcome, 'duplicate');
    assert.equal(engine.shipRetry.consecutiveFailures, 1);
    assert.match(engine.diagnostics.at(-1), /duplicate/);
  } finally {
    await cleanup(engine, chain);
  }
});

test('a stale success cannot erase a newer chain failure', async () => {
  const engine = fakeEngine();
  const oldChain = attachChain(engine);
  const oldAttempt = begin(engine, oldChain);
  engine.setSource('beta prose');
  const currentChain = attachChain(engine);
  const currentAttempt = begin(engine, currentChain);
  try {
    assert.equal(settleShippingBaseline(engine, currentChain, event(currentAttempt, {
      outcome: 'FAILED_DETERMINISTIC',
      failureClass: 'root-exit',
      pdfCertificateId: undefined,
    })).outcome, 'failed');
    assert.equal(engine.shipRetry.consecutiveFailures, 1);
    assert.equal(settleShippingBaseline(engine, oldChain, event(oldAttempt)).outcome, 'stale');
    assert.equal(engine.shipRetry.consecutiveFailures, 1);
    assert.equal(engine.shipRetry.lastFailureClass, 'root-exit');
  } finally {
    await cleanup(engine, oldChain, currentChain);
  }
});

// Since 4148b99 a baseline that certifies after the root source moved on is
// kept when everything else is the same (session, document epoch, preamble,
// dependencies, execution profile) and replayed forward to the current
// source, like a keystroke: under continuous typing every baseline used to
// be thrown away and the chain never became usable.
test('source ABA is not taken for the baseline\'s revision even when the bytes match: the baseline is replayed forward', async () => {
  const engine = fakeEngine('source A');
  const chain = attachChain(engine);
  const attempt = begin(engine, chain);
  try {
    engine.shipRetry.consecutiveFailures = 2;
    engine.shipBootTries = 2;
    engine.setSource('source B');
    engine.setSource('source A');
    let boots = 0;
    let replays = 0;
    const settled = settleShippingBaseline(engine, chain, event(attempt), () => boots++, () => replays++);
    assert.equal(settled.outcome, 'certified-behind', 'the same bytes at a later revision are not the certified revision');
    assert.equal(replays, 1, 'the baseline is carried forward to the current source');
    assert.equal(boots, 0, 'and not thrown away');
    assert.equal(engine.shipRetry.state, 'ready');
    assert.equal(engine.shipRetry.lastOutcome, 'certified-behind');
    assert.equal(engine.shipRetry.lastCertifiedSnapshot, attempt.snapshotId, 'what is certified is the snapshot it booted with');
    assert.notEqual(attempt.snapshotId, shippingInputSnapshot(engine).snapshotId);
    assert.equal(engine.shipRetry.consecutiveFailures, 0, 'a certified baseline of this lineage is a success');
    assert.equal(engine.shipBootTries, 0);
  } finally {
    await cleanup(engine, chain);
  }
});

test('a baseline built on an older production canonical seed is kept and replayed forward', async () => {
  const engine = fakeEngine('source with stable bytes');
  engine.shipDesiredCanonicalId = 7;
  engine.shipDesiredCanonicalHash = 'canonical-7';
  const chain = attachChain(engine);
  const attempt = begin(engine, chain);
  try {
    // (a canonical arrival during the build: it no longer restarts the baseline)
    engine.shipDesiredCanonicalId = 8;
    engine.shipDesiredCanonicalHash = 'canonical-8';
    let boots = 0;
    let replays = 0;
    assert.equal(settleShippingBaseline(engine, chain, event(attempt), () => boots++, () => replays++).outcome, 'certified-behind');
    assert.equal(replays, 1);
    assert.equal(boots, 0);
    assert.equal(engine.shipRetry.lastCertifiedSnapshot, attempt.snapshotId);
  } finally {
    await cleanup(engine, chain);
  }
});

test('a child edit received during boot gets checked by replay before starting a second baseline', async () => {
  const engine = fakeEngine('root source');
  const file = path.join(engine.docDir, 'child.tex');
  engine.shippingIncludeTrace = [{ actualPath: file, command: 'input', depth: 0, rootUnit: 1 }];
  engine.includes.set(file, { mtime: 1, text: 'before' });
  const chain = attachChain(engine);
  const attempt = begin(engine, chain);
  try {
    engine.srcRev++;
    engine.includes.set(file, { mtime: 2, text: 'after' });
    engine.shipPendingInputChanges = { text: 'root source', projectInputChanges: { changed: [file], removed: [], unknown: false } };
    let replays = 0;
    const result = settleShippingBaseline(engine, chain, event(attempt), () => assert.fail('unexpected reboot'), () => replays++);
    assert.equal(result.outcome, 'certified-behind');
    assert.equal(replays, 1);
    assert.equal(engine.shipRetry.lastCertifiedSnapshot, attempt.snapshotId);
  } finally { await cleanup(engine, chain); }
});

test('a certified baseline of another lineage is neutral and a new baseline is asked for', async () => {
  const included = (engine, text) => {
    const file = path.join(engine.docDir, 'child.tex');
    engine.includes.set(file, { mtime: 1, readPath: file, text });
    engine.shippingIncludeTrace = [{ actualPath: file, readPath: file, command: 'input', raw: 'child.tex', depth: 0,
      parentFile: path.join(engine.docDir, engine.file), rootUnit: 1 }];
  };
  for (const [name, before, change] of [
    ['the preamble', () => {}, (engine) => { engine.preHash = 'pre-2'; }],
    ['the document epoch', () => {}, (engine) => { engine.shipDocumentEpoch = 2; }],
    ['the session', () => {}, (engine) => { engine.shipSessionId = 'session-2'; }],
    ['an included file', (engine) => included(engine, 'B\n'), (engine) => included(engine, 'C\n')],
  ]) {
    const engine = fakeEngine('source that stays');
    before(engine);
    const chain = attachChain(engine);
    const attempt = begin(engine, chain);
    try {
      engine.shipRetry.consecutiveFailures = 2;
      engine.shipBootTries = 2;
      change(engine);
      let boots = 0;
      const settled = settleShippingBaseline(engine, chain, event(attempt), () => boots++,
        () => assert.fail(`${name} changed: nothing is replayed across lineages`));
      assert.equal(settled.outcome, 'certified-superseded', name);
      assert.equal(boots, 1, name);
      assert.equal(engine.shipRetry.consecutiveFailures, 2, 'stale success is neutral');
      assert.equal(engine.shipBootTries, 2);
      assert.equal(engine.shipRetry.lastCertifiedSnapshot, null);
    } finally {
      await cleanup(engine, chain);
    }
  }
});

test('shipping waits for a converged production seed instead of certifying inferred aux state', async () => {
  const engine = fakeEngine('source awaiting canonical');
  engine.mode = 'structured';
  engine.shipping = {};
  engine.shipBooting = false;
  engine.shipBootedFor = null;
  engine.canonical = { sourceMatches: () => false, last: null };
  try {
    await bootShipping(engine, {
      makeShipping: () => { throw new Error('must not create an unseeded lineage'); },
      paginateNow: () => { throw new Error('must not infer a production seed'); },
      computeToc: () => { throw new Error('must not infer a production seed'); },
      shipUpdate: () => {},
    });
    assert.equal(engine.shipRetry.state, 'waiting-canonical');
    assert.equal(engine.shipRetry.consecutiveFailures, 0, 'waiting is not a failed boot');
    assert.equal(engine.shipBootedFor, null);
  } finally {
    await cleanup(engine);
  }
});

test('shipping boot rejects a canonical seed from an older project-input epoch', async () => {
  const engine = fakeEngine('unchanged root with changed child');
  engine.mode = 'structured';
  engine.shipping = {};
  engine.shipBooting = false;
  engine.shipBootedFor = null;
  engine.canonical = {
    inputEpoch: 2,
    sourceMatches: () => true,
    last: { id: 1, inputEpoch: 1, seedFiles: { aux: '' } },
  };
  try {
    await bootShipping(engine, {
      makeShipping: () => { throw new Error('stale canonical seed must not boot shipping'); },
      paginateNow: () => { throw new Error('stale canonical seed must not paginate'); },
      computeToc: () => { throw new Error('stale canonical seed must not seed contents'); },
      shipUpdate: () => {},
    });
    assert.equal(engine.shipRetry.state, 'waiting-canonical');
    assert.equal(engine.shipBootedFor, null);
  } finally {
    await cleanup(engine);
  }
});

test('unsupported dependency refresh never retags the old shipping generation', async () => {
  const engine = fakeEngine('same root bytes');
  let released = 0;
  engine.canonical = { releaseAuthorityDeferral: () => { released++; } };
  engine.mode = 'structured';
  engine.shipBootedFor = engine.preHash;
  engine.shipDisabledFor = null;
  engine.shipGenRev.set(0, 1);
  engine.shipping = {
    gen: 0,
    err: null,
    resume: () => ({ mode: 'reboot-needed', reason: 'dependency-change-unobserved' }),
  };
  engine.srcRev = 2;
  let queued = 0;
  try {
    shipUpdate(engine, engine.store.get(engine.file), {
      changed: [], removed: [], unknown: true,
    }, () => queued++);
    assert.equal(engine.shipGenRev.get(0), 1);
    assert.equal(queued, 1);
    assert.equal(released, 1);
    assert.ok(engine.shipDesiredInputSnapshot, 'latest unsupported snapshot still blocks an older wave');
  } finally {
    await cleanup(engine);
  }
});

test('a replay started with its key is bound to the revision its update becomes, and what it reported before is handed on then', async () => {
  const engine = fakeEngine('alpha prose');
  let released = 0;
  engine.canonical = { releaseAuthorityDeferral: () => { released++; } };
  engine.mode = 'structured';
  engine.shipBootedFor = engine.preHash;
  engine.shipDisabledFor = null;
  const chain = attachChain(engine);
  let resumes = 0;
  chain.resume = () => { resumes++; chain.gen++; return { mode: 'resumed' }; };
  const waves = [];
  engine.onShipWave = (wave) => waves.push(wave);
  const noBoot = () => { throw new Error('a plain replay asks for no boot'); };
  const waveOf = (gen) => ({
    gen, snapshotId: engine.shipGenSnapshot.get(gen), pages: [1], changedPages: [1], deadlineAt: Date.now() + 5000,
  });
  try {
    // the key: the store holds the typed text, the update has not made it a revision yet
    engine.setSource('alpha prose typed');
    engine.srcRev--;
    const before = engine.srcRev;
    const text = engine.store.get(engine.file);
    shipUpdate(engine, text, null, noBoot, true);
    assert.equal(resumes, 1);
    assert.equal(engine.shipGenRev.get(chain.gen), before + 1);
    assert.equal(engine.shipEarly?.gen, chain.gen);
    // its wave is in before the resident has set the block
    chain.onWave(waveOf(chain.gen));
    assert.deepEqual(waves, [], 'no wave of a revision that does not exist yet');
    // the update is done: the same text is this revision now
    engine.srcRev++;
    shipUpdate(engine, text, null, noBoot);
    assert.equal(resumes, 1, 'the replay is not started a second time');
    assert.equal(engine.shipGenRev.get(chain.gen), engine.srcRev);
    assert.equal(engine.shipGenSnapshot.get(chain.gen), shippingInputSnapshot(engine).snapshotId);
    assert.deepEqual(waves.map((wave) => [wave.gen, wave.srcRev]), [[chain.gen, engine.srcRev]]);
    assert.equal(engine.shipEarly, null);
    assert.equal(released, 0, 'the compile of the document waits for the replay as it does for every key');
    chain.onWave(waveOf(chain.gen));
    assert.equal(waves.length, 2, 'what it reports from now on goes straight through');

    // the update ended with another text than the key had: asked again
    engine.setSource('alpha prose typed twice');
    engine.srcRev--;
    shipUpdate(engine, engine.store.get(engine.file), null, noBoot, true);
    assert.equal(resumes, 2);
    engine.setSource('alpha prose typed twice and more');
    shipUpdate(engine, engine.store.get(engine.file), null, noBoot);
    assert.equal(resumes, 3);
    assert.equal(engine.shipGenRev.get(chain.gen), engine.srcRev);

    // a chain that cannot take a plain replay is left to the update
    engine.shipStale = true;
    let queued = 0;
    engine.setSource('alpha prose typed again');
    engine.srcRev--;
    shipUpdate(engine, engine.store.get(engine.file), null, () => queued++, true);
    assert.equal(resumes, 3);
    assert.equal(queued, 0);
    assert.equal(engine.shipEarly, null);
  } finally {
    await cleanup(engine, chain);
  }
});

// The key is in the store before the update that makes it a revision has
// finished. A baseline that settles in between was replayed to the typed text
// under the revision before it, and its wave was dropped as an old one.
for (const where of ['waits for the lock', 'is being set']) {
  test(`a baseline that finishes while a key ${where} settles when the key is a revision, and its wave is shown`, async () => {
    const engine = fakeEngine('alpha prose');
    engine.canonical = { last: null, sourceMatches: () => false, releaseAuthorityDeferral() {} };
    engine.mode = 'structured';
    engine.shipBootedFor = engine.preHash;
    engine.shipDisabledFor = null;
    engine.keystrokePending = 0;
    engine.sourceUpdating = false;
    const chain = attachChain(engine);
    const attempt = begin(engine, chain);
    chain.info = () => ({ baselineReady: true });
    let resumes = 0;
    chain.resume = () => { resumes++; chain.gen++; return { mode: 'resumed' }; };
    const waves = [];
    engine.onShipWave = (wave) => waves.push(wave);
    try {
      engine.setSource('alpha prose typed');
      engine.srcRev--;
      if (where === 'is being set') engine.sourceUpdating = true; else engine.keystrokePending = 1;
      chain.onBaselineOutcome(event(attempt));
      assert.equal(resumes, 0, 'not replayed to a text that is no revision yet');
      assert.equal(engine.shipRetry.activeAttemptId, attempt.bootAttemptId);
      assert.equal(shippingBaselineInFlight(engine), true, 'the update leaves its text for the baseline');
      releaseHeldBaseline(engine);
      assert.equal(resumes, 0, 'the key is still not a revision');

      // the update ends
      engine.srcRev++;
      shipUpdate(engine, engine.store.get(engine.file), null, () => assert.fail('no reboot'));
      assert.equal(resumes, 0);
      engine.sourceUpdating = false;
      engine.keystrokePending = 0;
      releaseHeldBaseline(engine);
      assert.equal(engine.shipRetry.lastOutcome, 'certified-behind');
      assert.equal(resumes, 1);
      assert.equal(engine.shipGenRev.get(chain.gen), engine.srcRev);
      assert.equal(shippingBaselineInFlight(engine), false);
      chain.onWave({ gen: chain.gen, snapshotId: engine.shipGenSnapshot.get(chain.gen), pages: [1], changedPages: [1], deadlineAt: Date.now() + 5000 });
      assert.deepEqual(waves.map((wave) => wave.srcRev), [engine.srcRev]);
      releaseHeldBaseline(engine);
      assert.equal(resumes, 1, 'settled once');
    } finally {
      await cleanup(engine, chain);
    }
  });
}

test('a key in an included file does not cost the baseline that finishes while it is being set', async () => {
  const engine = fakeEngine('root source');
  const file = path.join(engine.docDir, 'child.tex');
  engine.shippingIncludeTrace = [{ actualPath: file, command: 'input', depth: 0, rootUnit: 1 }];
  engine.includes.set(file, { mtime: 1, text: 'before' });
  engine.canonical = { last: null, sourceMatches: () => false, releaseAuthorityDeferral() {} };
  engine.mode = 'structured';
  engine.shipBootedFor = engine.preHash;
  engine.shipDisabledFor = null;
  const chain = makeShippingChain(engine, () => assert.fail('unexpected reboot'));
  engine.shipping = chain;
  const attempt = begin(engine, chain);
  chain.info = () => ({ baselineReady: true });
  const asked = [];
  chain.resume = (text, state) => { asked.push(state); chain.gen++; return { mode: 'resumed' }; };
  try {
    engine.sourceUpdating = true;
    engine.includes.set(file, { mtime: 2, text: 'after' });
    chain.onBaselineOutcome(event(attempt));
    assert.equal(asked.length, 0);
    engine.srcRev++;
    shipUpdate(engine, 'root source', { changed: [file], removed: [], unknown: false }, () => assert.fail('unexpected reboot'));
    engine.sourceUpdating = false;
    releaseHeldBaseline(engine);
    assert.equal(engine.shipRetry.lastOutcome, 'certified-behind');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].changes.changed.length, 1, 'the chain is told which file changed');
    assert.equal(engine.shipGenRev.get(chain.gen), engine.srcRev);
  } finally {
    await cleanup(engine, chain);
  }
});

test('a baseline that finishes with nothing being typed settles at once', async () => {
  const engine = fakeEngine('alpha prose');
  engine.keystrokePending = 0;
  engine.sourceUpdating = false;
  const chain = attachChain(engine);
  const attempt = begin(engine, chain);
  try {
    // (a cold resume of the engine's own changes no source: nothing to wait for)
    engine.updating = true;
    engine.editPending = 1;
    chain.onBaselineOutcome(event(attempt));
    assert.equal(engine.shipRetry.lastOutcome, 'certified-current');
    assert.equal(engine.shipHeldBaseline, null);
  } finally {
    await cleanup(engine, chain);
  }
});

test('shipping boot keeps one immutable input epoch across deferred close and open', async () => {
  const source = String.raw`\documentclass{article}
\begin{document}
\input{child.tex}
\end{document}`;
  const engine = fakeEngine(source);
  const child = path.join(engine.docDir, 'child.tex');
  writeFileSync(child, 'B\n');
  engine.mode = 'structured';
  engine.shipBootedFor = engine.preHash;
  engine.shipDisabledFor = null;
  engine.pages = [];
  engine.blockLabelIdx = new Map();
  engine.labelTable = new Map();
  engine.shipLabelOverrides = new Map();
  engine.canonical = {
    inputEpoch: 1,
    sourceMatches: () => true,
    last: { id: 11, inputEpoch: 1, pdfHash: 'canonical-B', seedFiles: { aux: 'B' } },
  };
  const setChild = (text, mtime) => {
    writeFileSync(child, text);
    engine.includes.set(child, { mtime, readPath: child, text });
    engine.shippingIncludeTrace = [{
      actualPath: child,
      readPath: child,
      command: 'input',
      raw: 'child.tex',
      depth: 0,
      parentFile: path.join(engine.docDir, engine.file),
      rootUnit: 1,
    }];
  };
  setChild('B\n', 1);

  let releaseClose;
  let releaseOpen;
  const closeGate = new Promise((resolve) => { releaseClose = resolve; });
  const openGate = new Promise((resolve) => { releaseOpen = resolve; });
  engine.shipping = {
    rootPeer: { alive: true },
    disposed: false,
    close: () => closeGate,
  };
  const opened = [];
  const resumed = [];
  const replacement = {
    gen: 0,
    err: null,
    rootPeer: null,
    disposed: false,
    open: (text, options) => {
      opened.push({ text, options });
      return openGate;
    },
    resume: (text, inputState) => {
      replacement.gen++;
      resumed.push({ text, inputState });
      return { mode: 'resumed' };
    },
  };
  let queued = 0;
  let boot;
  try {
    boot = bootShipping(engine, {
      makeShipping: () => replacement,
      paginateNow: () => [],
      computeToc: () => ({ contents: {} }),
      shipUpdate: (text, changes) => shipUpdate(engine, text, changes, () => queued++),
    });
    await Promise.resolve();
    assert.equal(engine.shipBooting, true);

    setChild('C\n', 2);
    engine.srcRev = 2;
    engine.canonical.inputEpoch = 2;
    shipUpdate(engine, source, { changed: [child], removed: [] }, () => queued++);
    const pendingC = shippingInputState(engine, { changed: [child], removed: [] });
    assert.equal(engine.shipDesiredInputSnapshot, pendingC.identity.snapshotId,
      'the latest child universe blocks the boot snapshot during close');

    releaseClose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened.length, 1);
    assert.equal(opened[0].text, source);
    assert.equal(opened[0].options.inputState.dependencies[0].bytes.toString('utf8'), 'B\n');
    const bootSnapshot = opened[0].options.inputState.identity.snapshotId;
    assert.notEqual(bootSnapshot, engine.shipDesiredInputSnapshot,
      'the B boot cannot be presented as the accepted C revision');
    assert.equal(engine.shipGenRev.get(0), 1, 'generation zero keeps its captured revision');

    releaseOpen();
    await boot;
    // The child edit made during the boot is held while the baseline is
    // built and validated (4148b99): nothing is replayed onto a baseline
    // that has not certified, and no reboot is asked for behind its back.
    assert.equal(resumed.length, 0);
    assert.deepEqual(engine.shipPendingInputChanges?.projectInputChanges, { changed: [child], removed: [] });
    assert.equal(engine.shipDesiredInputSnapshot, pendingC.identity.snapshotId, 'the newest input stays the one wanted');
    assert.equal(engine.shipGenRev.get(0), 1);
    assert.equal(queued, 0);
    // The baseline certifies for the B universe. Another included file is
    // another lineage: it is not replayed forward, a new baseline is asked for.
    const settled = settleShippingBaseline(engine, replacement, event(replacement.bootAttempt), () => queued++,
      () => assert.fail('a dependency changed: the baseline is not replayed'));
    assert.equal(settled.outcome, 'certified-superseded');
    assert.equal(queued, 1);
    assert.equal(resumed.length, 0, 'the B baseline is never presented as the C revision');
  } finally {
    releaseClose?.();
    releaseOpen?.();
    await boot?.catch(() => {});
    await cleanup(engine);
  }
});

test('three attributable failures block only the same snapshot and a new snapshot can recover', async () => {
  const engine = fakeEngine('broken snapshot A');
  const chains = [];
  try {
    for (let index = 0; index < 3; index++) {
      const chain = attachChain(engine);
      chains.push(chain);
      const attempt = begin(engine, chain);
      assert.equal(settleShippingBaseline(engine, chain, event(attempt, {
        outcome: 'FAILED_DETERMINISTIC',
        failureClass: 'root-exit',
        pdfCertificateId: undefined,
      })).outcome, 'failed');
    }
    assert.equal(engine.shipRetry.consecutiveFailures, 3);
    assert.equal(shippingBootDelay(engine), null, 'same broken input is circuit-broken');

    engine.setSource('valid snapshot B');
    assert.equal(shippingBootDelay(engine), 800, 'a changed immutable snapshot gets a half-open attempt');
    const recovered = attachChain(engine);
    chains.push(recovered);
    const attempt = begin(engine, recovered);
    assert.equal(settleShippingBaseline(engine, recovered, event(attempt)).outcome, 'certified-current');
    assert.equal(engine.shipRetry.consecutiveFailures, 0);
    assert.equal(engine.shipRetry.state, 'ready');
  } finally {
    await cleanup(engine, ...chains);
  }
});

test('invalid generation and mismatched identity never reset retry accounting', async () => {
  const engine = fakeEngine();
  const chain = attachChain(engine);
  const attempt = begin(engine, chain);
  try {
    engine.shipRetry.consecutiveFailures = 2;
    engine.shipBootTries = 2;
    assert.equal(settleShippingBaseline(engine, chain, event(attempt, {
      baselineGeneration: 1,
    })).outcome, 'stale');
    assert.equal(engine.shipRetry.consecutiveFailures, 2);
  } finally {
    await cleanup(engine, chain);
  }
});
