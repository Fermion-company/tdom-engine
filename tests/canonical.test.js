// Canonical layer + safety gate — the two absolute conditions:
//   1. the final display converges to real LuaLaTeX output;
//   2. unknown/unsafe structure demotes to opaque instead of breaking.

import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  rmSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CanonicalRenderer,
  parseSynctexEditOutput,
  parseSynctexViewOutput,
  parsePdfTextBoxes,
  parsePdfPageGeometries,
  parsePdfGlobalContentTransform,
  syncTeXPointToDisplayed,
  displayedPointToSyncTeX,
  syncTeXBoxToDisplayed,
  pageTextBoxesShowCounterRotation,
} from '../engine/checkpoint/canonical.js';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { canonicalGeometryMismatchReasons } from '../engine/checkpoint/canonical-arrival.js';
import { classifyDocument, verifyTokens, tokenContainment } from '../engine/checkpoint/safety.js';
import { drain } from '../tools/harness.mjs';

const WORK = fileURLToPath(new URL('../.tdom-canon-test', import.meta.url));
const available = await promisify(execFile)('lualatex', ['--version'], { timeout: 15_000 }).then(
  () => true,
  () => false
);
const opts = available ? {} : { skip: 'lualatex not installed' };
const coordinateToolsAvailable = available && await Promise.all(['pdftops', 'pdftotext', 'pdfinfo', 'synctex'].map((cmd) =>
  promisify(execFile)(cmd, ['-v'], { timeout: 15_000 }).then(() => true, () => false)
)).then((results) => results.every(Boolean));
const coordinateOpts = coordinateToolsAvailable ? {} : { skip: 'LuaLaTeX/Poppler/SyncTeX tools not installed' };

test('SyncTeX reverse output keeps the first valid source result', () => {
  const result = parseSynctexEditOutput([
    'SyncTeX result begin',
    'Input:sections/intro.tex',
    'Line:14',
    'Column:3',
    'Input:main.tex',
    'Line:8',
    'Column:1',
  ].join('\n'), '/paper');
  assert.deepEqual(result, { file: '/paper/sections/intro.tex', line: 14, column: 3 });
});

test('SyncTeX forward output exposes an exact source anchor and line box', () => {
  const result = parseSynctexViewOutput([
    'SyncTeX result begin',
    'Page:2',
    'x:318.25',
    'y:144.5',
    'h:310',
    'v:147',
    'W:225',
    'H:10',
    'SyncTeX result end',
  ].join('\n'));
  assert.deepEqual(result, {
    page: 2,
    x: 318.25,
    y: 144.5,
    box: { left: 310, top: 137, right: 535, bottom: 149.5 },
  });
});

test('canonical PDF word boxes retain text and exact page coordinates', () => {
  const pages = parsePdfTextBoxes('<page width="612" height="792"><word xMin="10" yMin="20" xMax="30" yMax="40">A&amp;B</word></page>');
  assert.deepEqual(pages, [[{ text: 'A&B', left: 10, top: 20, right: 30, bottom: 40 }]]);
});

test('canonical PDF geometry is per-page and follows displayed rotation', () => {
  const papers = parsePdfPageGeometries([
    'Pages:           4',
    'Page    1 size:  612 x 792 pts (letter)',
    'Page    1 rot:   0',
    'Page    2 size:  420 x 600 pts',
    'Page    2 rot:   0',
    'Page    3 size:  420 x 600 pts',
    'Page    3 rot:   90',
    'Page    4 size:  700 x 400 pts',
    'Page    4 rot:   -90',
  ].join('\n'), 4);
  assert.deepEqual(papers, [
    { w: 612, h: 792, rotation: 0 },
    { w: 420, h: 600, rotation: 0 },
    { w: 600, h: 420, rotation: 90 },
    { w: 400, h: 700, rotation: 270 },
  ]);
});

test('SyncTeX points and boxes round-trip through every PDF page rotation', () => {
  const cases = [
    {
      paper: { w: 300, h: 400, rotation: 0 },
      expected: [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 0, y: 400 }, { x: 300, y: 400 }],
    },
    {
      paper: { w: 400, h: 300, rotation: 90 },
      expected: [{ x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 0 }, { x: 0, y: 300 }],
    },
    {
      paper: { w: 300, h: 400, rotation: 180 },
      expected: [{ x: 300, y: 400 }, { x: 0, y: 400 }, { x: 300, y: 0 }, { x: 0, y: 0 }],
    },
    {
      paper: { w: 400, h: 300, rotation: 270 },
      expected: [{ x: 0, y: 300 }, { x: 0, y: 0 }, { x: 400, y: 300 }, { x: 400, y: 0 }],
    },
  ];
  const nativeCorners = [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 0, y: 400 }, { x: 300, y: 400 }];
  for (const { paper, expected } of cases) {
    const displayed = nativeCorners.map((point) => syncTeXPointToDisplayed(point, paper));
    assert.deepEqual(displayed, expected, `rotation ${paper.rotation} maps all four corners`);
    assert.deepEqual(
      displayed.map((point) => displayedPointToSyncTeX(point, paper)),
      nativeCorners,
      `rotation ${paper.rotation} is exactly invertible`
    );
  }
  assert.deepEqual(
    syncTeXBoxToDisplayed({ left: 10, top: 20, right: 40, bottom: 60 }, cases[1].paper),
    { left: 340, top: 10, right: 380, bottom: 40 }
  );
});

test('pdflscape page-wide content matrix is composed before page rotation', () => {
  const postscript = [
    '%%Page: 1 1',
    '%%BeginPageSetup',
    '400 300 pdfSetupPaper',
    '270 rotate',
    '-300 0 translate',
    '%%EndPageSetup',
    'q',
    '[1 0 0 1 280 20] cm',
    'q',
    '[0 1 -1 0 0 0] cm',
    '[1 0 0 1 -280 -20] cm',
    '[1 0 0 1 294.944 265] Tm',
    '(TOPLEFT) Tj',
    '[1 0 0 1 594.944 30] Tm',
    '(BOTTOMRIGHT) Tj',
    'Q',
    'Q',
    // LaTeX commonly paints the folio after pdflscape restores the page
    // graphics state. It must not erase the dominant body transform.
    '(1) Tj',
    'showpage',
  ].join('\n');
  const matrix = parsePdfGlobalContentTransform(postscript);
  assert.deepEqual(matrix, [0, 1, -1, 0, 300, -260]);
  const paper = { w: 400, h: 300, rotation: 90 };
  const displayed = syncTeXPointToDisplayed({ x: 294.944, y: 135 }, paper, matrix);
  assert.ok(Math.abs(displayed.x - 34.944) < 1e-9);
  assert.ok(Math.abs(displayed.y - 35) < 1e-9);
  const roundTrip = displayedPointToSyncTeX(displayed, paper, matrix);
  assert.ok(Math.abs(roundTrip.x - 294.944) < 1e-9);
  assert.ok(Math.abs(roundTrip.y - 135) < 1e-9);
});

test('upright words diagnose a missing pdflscape transform without rejecting bare rotation', () => {
  const paper = { w: 400, h: 300, rotation: 90 };
  const upright = Array.from({ length: 4 }, (_, index) => ({
    left: index * 80,
    right: index * 80 + 60,
    top: 20,
    bottom: 32,
  }));
  const bareRotate = Array.from({ length: 4 }, (_, index) => ({
    left: 20,
    right: 32,
    top: index * 60,
    bottom: index * 60 + 45,
  }));
  assert.equal(pageTextBoxesShowCounterRotation(upright, paper), true);
  assert.equal(pageTextBoxesShowCounterRotation(bareRotate, paper), false);
  assert.equal(pageTextBoxesShowCounterRotation(upright.slice(0, 2), paper), false, 'sparse pages stay fallback-safe');
});

// -------------------------------------------- demand-paced authority cadence

test('canonical work paths use the filesystem-native spelling for SyncTeX', () => {
  const actual = WORK + '-realpath';
  const alias = WORK + '-realpath-alias';
  rmSync(actual, { recursive: true, force: true });
  rmSync(alias, { recursive: true, force: true });
  mkdirSync(actual, { recursive: true });
  symlinkSync(actual, alias, 'dir');
  const c = new CanonicalRenderer({ workDir: alias });
  try {
    assert.equal(c.workDir, realpathSync.native(actual),
      'the path queried through SyncTeX exactly matches the spelling recorded by lualatex');
  } finally {
    c.dispose();
    rmSync(alias, { force: true });
    rmSync(actual, { recursive: true, force: true });
  }
});

test('authority pressure: fast baseline, then deep idle + cost cooldown', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const c = new CanonicalRenderer({ workDir: WORK + '-pace' });
  try {
    // no compile yet: base debounce only (fast first exactness)
    assert.equal(c.delayFor(), c.debounceMs);
    // an 8s compile just finished: the next one waits at least factor× its
    // cost AND the writing-idle gate when no edit has started the stale clock
    c.last = { ms: 8000 };
    c.lastEndAt = Date.now();
    assert.ok(
      c.delayFor() >= 8000 * c.cooldownFactor - 100,
      `cooldown scales with compile cost (got ${c.delayFor()})`
    );
    assert.ok(c.delayFor() >= c.idleMs, 'never below the writing-idle gate');
    // the cooldown is capped (a pathological compile must still refresh
    // eventually) — but the cap is far above real compile times so it can
    // no longer break the duty-cycle bound the way the old 30s cap did
    c.last = { ms: 600_000 };
    assert.ok(c.delayFor() <= c.cooldownCapMs, 'cooldown capped');
    assert.ok(c.cooldownCapMs >= 8 * 60_000 || process.env.TDOM_CANON_COOLDOWN_CAP, 'cap far above real compiles');
    // Without an uncompiled edit's deadline the writing-idle gate remains.
    c.last = { ms: 8000 };
    c.lastEndAt = Date.now() - 8000 * c.cooldownFactor - 1000;
    assert.equal(c.delayFor(), c.idleMs);
    // opaque mode: the compile IS the display — short debounce once the
    // half-duty cooldown has passed…
    c.pressure = 'display';
    assert.equal(c.delayFor(), c.displayDebounceMs);
    // …but a compile that just ended paces the next by its own cost, so a
    // long document cannot recompile back-to-back while the user types
    c.lastEndAt = Date.now();
    c.last = { ms: 8000 };
    assert.ok(
      c.delayFor() >= 8000 * c.displayCooldownFactor - 100,
      `display pacing scales with compile cost (got ${c.delayFor()})`
    );
    // The first baseline can finish behind an edit for which the viewer has
    // no resident pixels. #drain grants exactly this immediate successor one
    // short-debounce catch-up instead of another long-document cooldown.
    c.pressure = 'authority';
    c.last.id = 1;
    c.pendingJob = { source: 'new', rev: 2, inputEpoch: c.inputEpoch, scheduledAt: Date.now() };
    c.coldBaselineCatchup = {
      baselineId: 1,
      rev: 2,
      inputEpoch: c.inputEpoch,
      source: 'new',
    };
    c.displayDemand = { rev: 2, inputEpoch: c.inputEpoch };
    c.activeDisplayDemandIds.add('viewer');
    c.residentImpossibleDemandIds.add('viewer');
    assert.equal(
      c.delayFor(c.pendingJob),
      c.displayDebounceMs,
      'a resident-impossible edit immediately behind the first baseline uses the short debounce'
    );
    c.residentImpossibleDemandIds.clear();
    assert.ok(
      c.delayFor(c.pendingJob) >= 8000 * c.displayCooldownFactor - 100,
      'the allowance does not bypass pacing while resident pixels can still arrive'
    );
  } finally {
    c.dispose();
  }
});

test('authority idle follows measured compile cost but continuous typing keeps its deadline', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const dir = mkdtempSync(WORK + '-quiet-edit-');
  const c = new CanonicalRenderer({ workDir: dir });
  try {
    c.last = { id: 1, rev: 1, inputEpoch: c.inputEpoch, ms: 200 };
    c.lastEndAt = 99_000;
    c.schedule('first keystroke', 2);
    assert.equal(c.timerDueAt, 101_500);
    t.mock.timers.setTime(101_300);
    c.schedule('second keystroke', 3);
    assert.equal(c.timerDueAt, 102_800, 'a short pause between words does not start a full compile');
    t.mock.timers.setTime(119_600);
    c.schedule('latest keystroke', 4);
    assert.equal(c.timerDueAt, 120_000, 'a sustained burst keeps the oldest edit deadline');
    c.last.ms = 1900;
    assert.equal(c.idleMs, 3800);
    c.partOfBook = true;
    assert.equal(c.idleMs, 1500, 'a chapter of a long book waits for a pause, not for what a compile takes');
    c.last.ms = 8000;
    assert.equal(c.idleMs, 4000);
    c.last.ms = 90_000;
    assert.equal(c.idleMs, 5000);
    c.lastEndAt = Date.now();
    Object.assign(c.last, { ms: 21_000, passes: 2, settledPassMs: 8000 });
    assert.equal(c.delayFor(), 8000, 'the paper of what was typed on the way into a chapter waits one pass, not what the move took');
    c.displayDemand = { rev: c.pendingJob.rev, inputEpoch: c.inputEpoch };
    assert.equal(c.delayFor(), 8000, 'nor when the viewer asks for that paper');
    c.displayDemand = null;
    Object.assign(c.last, { ms: 90_000, passes: 1 });
    c.partOfBook = false;
    assert.equal(c.idleMs, 30_000);
    assert.equal(c.delayFor(), 180_000, 'an expensive compile retains its cost cooldown');
  } finally {
    c.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a late resident refusal spends the current edit debounce once', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const workDir = mkdtempSync(WORK + '-reflow-clock-');
  const c = new CanonicalRenderer({ workDir, displayDebounceMs: 350 });
  try {
    c.last = { id: 2, rev: 1, ms: 100, inputEpoch: c.inputEpoch };
    c.lastEndAt = 95_000;
    c.schedule('first edit', 2);
    c.requestDisplay(2, 0, { demandId: 'paper', residentImpossible: false });
    t.mock.timers.setTime(100_230);
    c.requestDisplay(2, 0, { demandId: 'paper', residentImpossible: true });
    assert.equal(c.delayFor(), 120);
    assert.equal(c.timerDueAt, 100_350);
    t.mock.timers.setTime(100_450);
    assert.equal(c.delayFor(), 0);
    c.lastEndAt = Date.now();
    assert.equal(c.delayFor(), 100 * c.displayCooldownFactor);
    c.schedule('next edit', 3);
    assert.equal(c.requestDisplay(2, 0, { demandId: 'old', residentImpossible: true }).accepted, false);
    c.requestDisplay(3, 0, { demandId: 'next', residentImpossible: true });
    assert.equal(c.delayFor(), 350, 'a fresh source revision has its own quiet period');
  } finally {
    c.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('a revision whose replay was refused for its page count starts its paper on the display cadence', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const workDir = mkdtempSync(WORK + '-repaginated-');
  const c = new CanonicalRenderer({ workDir, displayDebounceMs: 350 });
  try {
    c.last = { id: 2, rev: 1, ms: 4000, pageCount: 18, inputEpoch: c.inputEpoch };
    c.lastEndAt = 80_000;
    c.schedule('the line that opens a nineteenth page', 2);
    assert.equal(c.timerDueAt, 108_000, 'the edit alone waits out the idle window of a four second compile');
    // the replay of this revision came back with another page count
    t.mock.timers.setTime(100_400);
    c.noteRepagination(2, null);
    c.releaseAuthorityDeferral();
    assert.equal(c.timerDueAt, 100_400, 'no exact page can come before this compile: it starts at once');
    // behind a compile that just ended, the cost cooldown still holds
    c.lastEndAt = 100_000;
    assert.equal(c.delayFor(), 4000 * c.displayCooldownFactor - 400);
    // the next keystroke is a new revision with its own quiet period
    c.schedule('one more letter', 3);
    assert.equal(c.pendingJob.repaginated, undefined);
    c.lastEndAt = 80_000;
    assert.equal(c.delayFor(), 8000, 'a revision no replay has refused keeps the idle window');
    // a refusal for a revision already left behind changes nothing
    c.noteRepagination(2, null);
    assert.equal(c.pendingJob.repaginated, undefined);
  } finally {
    c.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('a revision whose replay wrote other page numbers starts its paper at once, from those numbers', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const workDir = mkdtempSync(WORK + '-outputs-moved-');
  const c = new CanonicalRenderer({ workDir, displayDebounceMs: 350 });
  const entry = (page) => `\\contentsline {section}{\\numberline {3}Rates}{${page}}{}%\n`;
  const aux = (page) => `\\relax \n\\@writefile{toc}{\\contentsline {section}{\\numberline {3}Rates}{${page}}{}\\protected@file@percent }\n\\newlabel{sec:rates}{{3}{${page}}}\n`;
  const outputs = { before: { aux: aux(7), toc: entry(7) }, after: { aux: aux(8), toc: entry(8) } };
  try {
    c.last = { id: 2, rev: 1, ms: 4000, pageCount: 18, inputEpoch: c.inputEpoch, seedFiles: { ...outputs.before } };
    c.lastEndAt = 80_000;
    writeFileSync(path.join(workDir, 'canon.aux'), outputs.before.aux);
    writeFileSync(path.join(workDir, 'canon.toc'), outputs.before.toc);
    c.schedule('the line that moves a heading to the next page', 2);
    assert.equal(c.timerDueAt, 108_000, 'the edit alone waits out the idle window of a four second compile');
    t.mock.timers.setTime(100_400);
    c.noteOutputsMoved(2, outputs);
    c.releaseAuthorityDeferral();
    assert.equal(c.timerDueAt, 100_400, 'no exact page can come before this compile: it starts at once');
    assert.deepEqual(c.pendingJob.outputSeed, { ...outputs, baseline: 2 });
    // other than page numbers, or not over the files this renderer holds: no seed, and still at once
    c.schedule('one more letter', 3);
    c.noteOutputsMoved(3, { before: outputs.before, after: { aux: aux(8).replace('{3}', '{4}'), toc: entry(8) } });
    assert.equal(c.pendingJob.repaginated, true);
    assert.equal(c.pendingJob.outputSeed, undefined);
    c.schedule('and another', 4);
    c.noteOutputsMoved(4, { before: { aux: aux(6), toc: entry(6) }, after: outputs.after });
    assert.equal(c.pendingJob.outputSeed, undefined);
    // a refusal for a revision already left behind changes nothing
    c.schedule('a newer one', 5);
    c.noteOutputsMoved(4, outputs);
    assert.equal(c.pendingJob.repaginated, undefined);
  } finally {
    c.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('authority pacing: passes that settled the aux family are not charged to the next edit twice', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 500_000 });
  const c = new CanonicalRenderer({ workDir: WORK + '-pass-pacing' });
  t.after(() => c.dispose());
  c.lastEndAt = Date.now();
  c.maxStaleMs = 0;
  c.authorityStaleSince = 0;
  const pause = (last) => { c.last = { id: 1, rev: 1, ...last }; return c.delayFor({ rev: 2 }); };
  assert.equal(pause({ ms: 12_000, passes: 1, settledPassMs: 12_000 }), 24_000, 'one pass: twice its cost, as before');
  assert.equal(pause({ ms: 25_000, passes: 2, settledPassMs: 12_000 }), 25_000);
  assert.equal(pause({ ms: 37_000, passes: 3, settledPassMs: 12_000 }), 37_000, 'never less than the compile itself');
  assert.equal(pause({ ms: 20_000, passes: 2, settledPassMs: 15_000 }), 30_000);
  assert.equal(pause({ ms: 12_000, passes: 2 }), 24_000, 'an adopted Build says only what it took in all');
});

test('what was typed during the first compile follows it without a cost cooldown', opts, async () => {
  const c = new CanonicalRenderer({ workDir: WORK + '-opening-typed', debounceMs: 0 });
  c.cooldownFactor = 1000;
  try {
    c.schedule(DOC1, 1);
    await untilRunning(c);
    c.schedule(DOC1.replace('Page one canonical test.', 'Page one typed while it opened.'), 2);
    const typedAt = Date.now();
    const deadline = typedAt + 30_000;
    while (c.last?.rev !== 2) {
      assert.ok(Date.now() < deadline, 'the paper of what was typed must follow');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    c.schedule(DOC1.replace('Page one canonical test.', 'Page one typed later.'), 3);
    assert.ok(c.info().scheduledInMs >= 100_000, `later edits are paced by cost (${c.info().scheduledInMs} ms)`);
  } finally {
    c.dispose();
  }
});

test('authority staleness: idle, deadline and cooldown use independent clocks', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const c = new CanonicalRenderer({ workDir: WORK + '-staleness', idleMs: 1000, maxStaleMs: 2000 });
  try {
    c.last = { id: 1, rev: 1, ms: 100, inputEpoch: c.inputEpoch };
    c.lastEndAt = 90_000;
    c.schedule('first edit', 2);
    assert.equal(c.delayFor(), 1000, 'the ordinary idle delay is unchanged');
    t.mock.timers.setTime(100_400);
    assert.equal(c.delayFor(c.pendingJob, { preserveIdleStart: true }), 600);
    c.schedule('second edit', 3);
    assert.equal(c.timerDueAt, 101_400, 'idle restarts after another edit');
    t.mock.timers.setTime(101_500);
    c.schedule('third edit', 4);
    assert.equal(c.pendingJob.staleSince, 100_000, 'replacement keeps the oldest edit');
    assert.equal(c.timerDueAt, 102_000, 'continuous edits cannot move the deadline');
    t.mock.timers.setTime(102_000);
    assert.equal(c.delayFor(), 0, 'max staleness expires without a quiet pause');
    c.lastEndAt = Date.now();
    c.last.ms = 5000;
    c.cooldownFactor = 2;
    c.cooldownCapMs = 6000;
    assert.equal(c.delayFor(), 6000, 'even an overdue edit waits for the capped cost cooldown');
    t.mock.timers.setTime(108_000);
    assert.equal(c.delayFor(), 0);

    c.pressure = 'display';
    assert.equal(c.delayFor(), c.displayDebounceMs, 'opaque cadence ignores the authority deadline');
    c.pressure = 'authority';
    c.requestDisplay(4, 0, { demandId: 'viewer' });
    assert.equal(c.delayFor(), c.displayDebounceMs, 'display demand keeps its own cadence');
  } finally {
    c.dispose();
    rmSync(WORK + '-staleness', { recursive: true, force: true });
  }
});

test('an opened manuscript starts its first paper immediately and later edits retain their debounce', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const work = WORK + '-first-paper';
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 2500 });
  try {
    c.schedule('manuscript', 1, { firstPaper: true });
    assert.equal(c.info().scheduledInMs, 0);
    c.schedule('manuscript', 1);
    assert.equal(c.info().scheduledInMs, 0);
    c.schedule('revised manuscript', 2);
    assert.equal(c.info().scheduledInMs, 2500);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('authority staleness: the first baseline also starts during continuous editing', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const c = new CanonicalRenderer({ workDir: WORK + '-baseline-staleness', debounceMs: 2500, maxStaleMs: 20_000 });
  try {
    c.schedule('first', 1);
    assert.equal(c.delayFor(), 2500);
    t.mock.timers.setTime(119_500);
    c.schedule('newest', 2);
    assert.equal(c.delayFor(), 500);
    assert.equal(c.timerDueAt, 120_000);
  } finally {
    c.dispose();
    rmSync(WORK + '-baseline-staleness', { recursive: true, force: true });
  }
});

test('authority staleness: shipping cannot keep a background compile paused past the deadline', (t) => {
  t.mock.method(CanonicalRenderer.prototype, 'prepareSyncTeXHelper', async () => false);
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const c = new CanonicalRenderer({ workDir: WORK + '-paused-staleness', maxStaleMs: 2000 });
  try {
    c.authorityStaleSince = Date.now();
    c.authorityChildren.add({ pid: 123 });
    assert.equal(c.deferAuthority(900), true);
    assert.deepEqual(signals, [[-123, 'SIGSTOP']]);
    t.mock.timers.setTime(101_500);
    assert.equal(c.deferAuthority(900), true);
    assert.equal(c.authorityPausedUntil, 102_000);
    t.mock.timers.tick(500);
    assert.deepEqual(signals.at(-1), [-123, 'SIGCONT']);
    assert.equal(c.deferAuthority(900), false, 'subsequent keystrokes cannot pause overdue authority');
    // A normal Build still owns exclusive heavy-TeX time.
    c.buildLease = { requestId: 'build' };
    c.authorityPausedPids.set(123, true);
    const count = signals.length;
    c.deferAuthority(900);
    assert.equal(signals.length, count, 'a Build lease is never bypassed');
    c.buildLease = null;
    c.authorityPausedPids.clear();
    c.authorityChildren.clear();
  } finally {
    c.dispose();
    rmSync(WORK + '-paused-staleness', { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ safety gate

test('safety gate: clean documents pass, page-mechanism hazards demote', () => {
  const clean = classifyDocument(
    '\\documentclass{article}\\usepackage{amsmath}\\usepackage{tikz}',
    'Hello \\ref{a} $x^2$.'
  );
  assert.equal(clean.safe, true);
  assert.equal(classifyDocument('\\documentclass{article}\\usepackage{everypage}', '').safe, false);
  const twoColumn = classifyDocument('\\documentclass[a4paper,twocolumn]{article}', 'body');
  assert.equal(twoColumn.safe, true);
  assert.equal(twoColumn.previewPolicy, 'canonical-anchor');
  const switchedColumns = classifyDocument(
    '\\documentclass{article}',
    '\\onecolumn Title copy.\\twocolumn Body copy.'
  );
  assert.equal(switchedColumns.safe, true);
  assert.equal(switchedColumns.previewPolicy, 'canonical-anchor');
  assert.deepEqual(switchedColumns.previewReasons, ['body column switch']);
  assert.equal(classifyDocument('\\documentclass[landscape]{article}', '').safe, false);
  assert.equal(classifyDocument('\\documentclass{article}\\AtBeginShipout{x}', '').safe, false);
  assert.equal(classifyDocument('\\documentclass{article}', '\\output={\\shipout\\box255}').safe, false);
  assert.equal(classifyDocument('\\documentclass{article}', '\\AddToHook{shipout/before}{x}').safe, false);
  assert.equal(
    classifyDocument('\\documentclass{article}', '\\begin{verbatim}\\output={x}\\end{verbatim}').safe,
    true,
    'literal examples do not acquire primitive access'
  );
  // tex64-internal #64: rotated pages keep the document structured; the
  // canonical/ShippingChain surface shows them in their own geometry.
  const landscapePackage = classifyDocument('\\documentclass{article}\\usepackage{pdflscape}', 'body');
  assert.equal(landscapePackage.safe, true);
  assert.equal(landscapePackage.previewPolicy, 'shipping-exact');
  assert.equal(classifyDocument('\\documentclass{article}', '\\pagewidth=420pt body').safe, false);
  assert.equal(classifyDocument('\\documentclass{article}', '\\pdfvariable pageattr{/Rotate 90} body').safe, false);
  const landscapeBody = classifyDocument('\\documentclass{article}', '\\begin{landscape}body\\end{landscape}');
  assert.equal(landscapeBody.safe, true);
  assert.equal(landscapeBody.previewPolicy, 'shipping-exact');
  // \marginpar stays STRUCTURED since the canonical-only block tier
  // (paper drafts carry \todo marks routinely): the block's body typesets
  // in-chain, the margin pixels come from the canonical layer
  assert.equal(classifyDocument('\\documentclass{article}', 'a \\marginpar{note} b').safe, true);
  // \includepdf demotes the BLOCK (isolated exact-render rescue ships its
  // foreign pages), never the document — gate granularity is block-first
  assert.equal(classifyDocument('\\documentclass{article}\\usepackage{pdfpages}', 'a \\includepdf{x.pdf}').safe, true);
  // commented-out hazards do not demote
  assert.equal(classifyDocument('\\documentclass{article}\n% \\twocolumn', 'body').safe, true);
  // block-level rescue targets stay structured at the document level
  assert.equal(
    classifyDocument('\\documentclass{article}\\usepackage{multicol}', '\\begin{multicols}{2}x\\end{multicols}').safe,
    true
  );
});

test('canonical geometry gate rejects any non-single viewport proof', () => {
  const geometry = { paperwidth: 612, paperheight: 792 };
  assert.deepEqual(canonicalGeometryMismatchReasons(geometry, {
    pageCount: 2,
    papers: [{ w: 612.1, h: 791.9, rotation: 0 }, { w: 612, h: 792, rotation: 0 }],
  }), []);
  assert.match(canonicalGeometryMismatchReasons(geometry, {
    pageCount: 2,
    papers: [{ w: 612, h: 792, rotation: 0 }, { w: 420, h: 600, rotation: 0 }],
  })[0], /page 2 is 420\.000x600\.000pt/);
  assert.match(canonicalGeometryMismatchReasons(geometry, {
    pageCount: 1,
    papers: [{ w: 792, h: 612, rotation: 90 }],
  })[0], /\/Rotate 90/);
  assert.match(canonicalGeometryMismatchReasons(geometry, {
    pageCount: 2,
    papers: [{ w: 612, h: 792, rotation: 0 }],
  })[0], /geometry is incomplete/);
});

test('verification tokens: containment is robust across scripts and line breaks', () => {
  const prov = verifyTokens('The quick brown fox 123 jumps');
  const canon = verifyTokens('THE QUICK\nbrown fox 123 jumps over the lazy dog');
  assert.equal(tokenContainment(prov, canon), 1);
  const jp = verifyTokens('組版エンジンの検証パス');
  assert.ok(jp.length >= 5, 'CJK bigrams extracted');
  assert.ok(tokenContainment(jp, verifyTokens('これは組版エンジンの検証パスです')) === 1);
  assert.ok(tokenContainment(verifyTokens('completely different words'), canon) < 0.5);
});

// ---------------------------------------------------- canonical renderer

const DOC1 = [
  '\\documentclass{article}',
  '\\begin{document}',
  'Page one canonical test.',
  '\\newpage',
  'Page two.',
  '\\end{document}',
  '',
].join('\n');

// tex64-internal #121: a compile started on a half-typed command failed;
// the edits had moved on, yet the next compile waited the cost cooldown of
// the long document (94 s) behind it, and the pages only canonical paints
// stayed without it. Once per run of failures the next source's compile
// waits only for the writing pause.
test('a failure the edits have moved past does not hold the next compile behind the cost cooldown', opts, async () => {
  const work = WORK + '-failure-waiver';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, idleMs: 300, maxStaleMs: 600_000 });
  try {
    await c.ensure(DOC1, 1);
    // a long document's compile: its cost cooldown is far longer than any pause
    c.last.ms = c.last.settledPassMs = 60_000;
    c.cooldownFactor = 2;
    const broken = DOC1.replace('Page two.', '\\clearpa Page two.');
    c.schedule(broken, 2);
    await c.settle();
    assert.equal(c.info().errorRev, 2, 'the half-typed source failed');
    assert.ok(c.delayFor({ rev: 2, scheduledAt: Date.now() }) >= 100_000, 'the failed source itself is paced as before');
    c.schedule(DOC1.replace('Page two.', '\\clearpage Page two.'), 3);
    const due = c.info().scheduledInMs;
    assert.ok(due !== null && due <= 300, `the next source waits only for the pause (${due} ms)`);
    // it fails again: a source that keeps failing keeps the duty bound
    c.schedule(DOC1.replace('Page two.', '\\Kou{ Page two.'), 4);
    await c.settle();
    assert.equal(c.info().errorRev, 4);
    c.schedule(DOC1.replace('Page two.', 'Page two, typed.'), 5);
    assert.ok(c.info().scheduledInMs >= 100_000, `back on the cost cooldown (${c.info().scheduledInMs} ms)`);
    // a landed compile gives the waiver back
    await c.settle();
    assert.equal(c.info().rev, 5);
    c.last.ms = c.last.settledPassMs = 60_000;
    c.schedule(broken, 6);
    await c.settle();
    c.schedule(DOC1, 7);
    assert.ok(c.info().scheduledInMs <= 300);
    // so does a good generation made current without a compile: an undo back
    // to a compiled source (audit/scratch waiver.mjs: the next independent
    // failure's correction waited 120 s), and a document switch
    c.schedule(broken, 8);
    await c.settle();
    c.schedule(DOC1.replace('Page two.', '\\TdomNoSuchCommand Page two.'), 9);
    await c.settle();
    assert.equal(c.info().errorRev, 9);
    assert.equal(c.failureWaiverUsed, true, 'two failures in a row used the waiver');
    c.schedule(DOC1.replace('Page two.', 'Page two, typed.'), 10);
    assert.equal(c.info().rev, 10, 'the undo rebinds the compiled generation');
    assert.equal(c.failureWaiverUsed, false);
    c.schedule(broken, 11);
    await c.settle();
    c.schedule(DOC1.replace('Page two.', 'Page two, again.'), 12);
    assert.ok(c.info().scheduledInMs <= 300, `a new run of failures has its waiver (${c.info().scheduledInMs} ms)`);
    // and so does an export that compiles past the failure (audit/scratch
    // ensure-waiver.mjs: the next healthy edit was due in 300 ms instead of
    // its 120 s cooldown)
    await c.settle();
    c.schedule(broken, 13);
    await c.settle();
    assert.equal(c.info().errorRev, 13);
    assert.equal(c.failedBehindRev, 13);
    await c.ensure(DOC1.replace('Page two.', 'Page two, exported.'), 14);
    assert.equal(c.info().rev, 14);
    assert.equal(c.failedBehindRev, null, 'the exported generation is past the failure');
    c.last.ms = c.last.settledPassMs = 60_000;
    c.schedule(DOC1.replace('Page two.', 'Page two, after the export.'), 15);
    assert.ok(c.info().scheduledInMs >= 100_000, `the next edit keeps its cost cooldown (${c.info().scheduledInMs} ms)`);
    c.failureWaiverUsed = true;
    c.failedBehindRev = 12;
    await c.resetDocument(work);
    assert.equal(c.failureWaiverUsed, false);
    assert.equal(c.failedBehindRev, null);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('ensuring the opening baseline consumes its scheduled copy', opts, async () => {
  const workDir = path.join(WORK, 'ensure-opening-baseline');
  const canonical = new CanonicalRenderer({ workDir, debounceMs: 60_000 });
  try {
    canonical.schedule(DOC1, 1);
    assert.equal(canonical.info().scheduledRev, 1);
    const accepted = await canonical.ensure(DOC1, 1);
    assert.equal(canonical.info().id, accepted.id);
    assert.equal(canonical.info().inFlight, false);
  } finally {
    await canonical.dispose();
  }
});

test('first baseline credit survives a soft demand until the viewer escalates it', opts, async () => {
  const work = WORK + '-cold-baseline-escalation';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({
    workDir: work,
    debounceMs: 0,
    displayDebounceMs: 100,
  });
  const waitFor = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    c.schedule(DOC1, 1);
    await waitFor(() => c.info().runningRev === 1, 'the first baseline to start');

    const next = DOC1.replace('Page one canonical test.', 'Page one edited while baseline compiles.');
    c.schedule(next, 2);
    assert.deepEqual(
      c.requestDisplay(2, 0, { demandId: 'viewer', residentImpossible: false }),
      { accepted: true, duplicate: false }
    );

    await waitFor(
      () => c.info().id === 1 && c.info().runningRev === null && c.info().scheduledRev === 2,
      'the first baseline to land behind the pending edit'
    );
    assert.equal(c.coldBaselineCatchup?.rev, 2,
      'the actual drain grants its immediate pending successor one catch-up credit');
    assert.ok(c.info().scheduledInMs > c.displayDebounceMs,
      'a soft demand alone retains the normal cost cooldown');

    assert.deepEqual(
      c.requestDisplay(2, 0, { demandId: 'viewer', residentImpossible: true }),
      { accepted: false, duplicate: true }
    );
    assert.ok(c.info().scheduledInMs <= c.displayDebounceMs,
      'the late hard escalation re-arms the credited job at the short debounce');
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

const MIXED_PAPER_DOC = [
  '\\documentclass{article}',
  '\\usepackage{pdflscape}',
  '\\begin{document}',
  'Default portrait page.',
  '\\newpage',
  '\\pagewidth=420pt',
  '\\pageheight=600pt',
  'Small portrait page.',
  '\\begin{landscape}',
  'The same small page, rotated for display.',
  '\\end{landscape}',
  '\\pagewidth=700pt',
  '\\pageheight=400pt',
  'Wide physical page.',
  '\\end{document}',
  '',
].join('\n');

const OPAQUE_MIXED_COORD_DOC = [
  '\\documentclass{article}',
  '\\pagestyle{empty}',
  '\\begin{document}',
  'Default editable target.',
  '\\newpage',
  '\\pagewidth=420pt',
  '\\pageheight=600pt',
  'Small editable target.',
  '\\newpage',
  '\\pdfvariable pageattr{/Rotate 90}',
  'Rotated editable target.',
  '\\end{document}',
  '',
].join('\n');

const INDIRECT_MIXED_COORD_DOC = [
  '\\documentclass{article}',
  '\\pagestyle{empty}',
  '\\begin{document}',
  'Default indirect target.',
  '\\newpage',
  '\\csname pagewidth\\endcsname=420pt',
  '\\csname pageheight\\endcsname=600pt',
  'Small indirect target.',
  '\\end{document}',
  '',
].join('\n');

const INDIRECT_ROTATED_COORD_DOC = [
  '\\documentclass{article}',
  '\\pagestyle{empty}',
  '\\begin{document}',
  'Default indirect target.',
  '\\newpage',
  '\\csname pdfvariable\\endcsname pageattr{/Rotate 90}',
  'Rotated indirect target.',
  '\\end{document}',
  '',
].join('\n');

const ROTATED_SYNC_DOC = [
  '\\documentclass{article}',
  '\\usepackage[paperwidth=300bp,paperheight=400bp,margin=0bp]{geometry}',
  '\\pagestyle{empty}',
  '\\setlength{\\unitlength}{1bp}',
  '\\begin{document}',
  '\\pdfvariable pageattr{/Rotate 0}',
  '\\begin{picture}(300,400)',
  '\\put(10,380){\\mbox{P0-TL}}',
  '\\put(210,380){\\mbox{P0-TR}}',
  '\\put(10,20){\\mbox{P0-BL}}',
  '\\put(210,20){\\mbox{P0-BR}}',
  '\\end{picture}\\newpage',
  '\\pdfvariable pageattr{/Rotate 90}',
  '\\begin{picture}(300,400)',
  '\\put(10,380){\\mbox{P90-TL}}',
  '\\put(210,380){\\mbox{P90-TR}}',
  '\\put(10,20){\\mbox{P90-BL}}',
  '\\put(210,20){\\mbox{P90-BR}}',
  '\\end{picture}\\newpage',
  '\\pdfvariable pageattr{/Rotate 180}',
  '\\begin{picture}(300,400)',
  '\\put(10,380){\\mbox{P180-TL}}',
  '\\put(210,380){\\mbox{P180-TR}}',
  '\\put(10,20){\\mbox{P180-BL}}',
  '\\put(210,20){\\mbox{P180-BR}}',
  '\\end{picture}\\newpage',
  '\\pdfvariable pageattr{/Rotate 270}',
  '\\begin{picture}(300,400)',
  '\\put(10,380){\\mbox{P270-TL}}',
  '\\put(210,380){\\mbox{P270-TR}}',
  '\\put(10,20){\\mbox{P270-BL}}',
  '\\put(210,20){\\mbox{P270-BR}}',
  '\\end{picture}',
  '\\end{document}',
  '',
].join('\n');

const PDFLSCAPE_SYNC_DOC = [
  '\\documentclass{article}',
  '\\usepackage[paperwidth=300bp,paperheight=400bp,margin=20bp]{geometry}',
  '\\usepackage{pdflscape}',
  '\\pagestyle{empty}',
  '\\setlength{\\unitlength}{1bp}',
  '\\begin{document}',
  '\\begin{landscape}',
  '\\begin{picture}(360,260)',
  '\\put(0,245){\\mbox{LS-TL}}',
  '\\put(300,245){\\mbox{LS-TR}}',
  '\\put(0,10){\\mbox{LS-BL}}',
  '\\put(300,10){\\mbox{LS-BR}}',
  '\\end{picture}',
  '\\end{landscape}',
  '\\end{document}',
  '',
].join('\n');
const PDFLSCAPE_FOLIO_SYNC_DOC = PDFLSCAPE_SYNC_DOC.replace('\\pagestyle{empty}\n', '');

async function assertDisplayedWordClicks(canonicalRenderer, generation, source, markerPattern) {
  const pages = await canonicalRenderer.pageTextBoxes(generation.id);
  assert.ok(pages, 'pdftotext word boxes available');
  const sourceLines = source.split('\n');
  let checked = 0;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    for (const word of pages[pageIndex]) {
      if (!markerPattern.test(word.text)) continue;
      markerPattern.lastIndex = 0;
      checked++;
      const expectedLine = sourceLines.findIndex((line) => line.includes(`{${word.text}}`)) + 1;
      assert.ok(expectedLine > 0, `source marker exists for ${word.text}`);
      const x = (word.left + word.right) / 2;
      const y = (word.top + word.bottom) / 2;
      const hit = await canonicalRenderer.reverseSync({ page: pageIndex + 1, x, y, id: generation.id });
      assert.equal(hit?.line, expectedLine, `${word.text} display-pixel click maps to its exact source line`);
      const anchors = await canonicalRenderer.forwardSyncAll({
        file: path.join(canonicalRenderer.workDir, 'canon.tex'),
        line: expectedLine,
        id: generation.id,
      });
      assert.ok(anchors.some((anchor) => anchor.page === pageIndex + 1 &&
        anchor.x >= word.left - 2 && anchor.x <= word.right + 2 &&
        anchor.y >= word.top - 6 && anchor.y <= word.bottom + 6),
      `${word.text} forward anchor is in displayed word coordinates`);
    }
  }
  return checked;
}

test('real /Rotate 0/90/180/270 pages synchronize displayed corner clicks', coordinateOpts, async () => {
  const work = WORK + '-rotated-sync';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    const generation = await c.ensure(ROTATED_SYNC_DOC, 1);
    assert.deepEqual(generation.papers.map((paper) => paper.rotation), [0, 90, 180, 270]);
    assert.equal(await assertDisplayedWordClicks(c, generation, ROTATED_SYNC_DOC, /^P(?:0|90|180|270)-(?:TL|TR|BL|BR)$/), 16);
  } finally {
    c.dispose();
  }
});

test('real pdflscape content matrix keeps displayed corner clicks and anchors exact', coordinateOpts, async () => {
  const work = WORK + '-pdflscape-sync';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    const generation = await c.ensure(PDFLSCAPE_SYNC_DOC, 1);
    assert.deepEqual(generation.papers.map((paper) => paper.rotation), [90]);
    assert.equal(await assertDisplayedWordClicks(c, generation, PDFLSCAPE_SYNC_DOC, /^LS-(?:TL|TR|BL|BR)$/), 4);
    const matrix = c.syncTransformCache.get(`${generation.id}:1`);
    assert.ok(Array.isArray(matrix) && Math.abs(matrix[1]) > 0.9 && Math.abs(matrix[2]) > 0.9,
      'pdflscape counter-rotation was recovered rather than treated as bare /Rotate');
  } finally {
    c.dispose();
  }
});

test('real pdflscape synchronization ignores a folio outside the body transform', coordinateOpts, async () => {
  const work = WORK + '-pdflscape-folio-sync';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    const generation = await c.ensure(PDFLSCAPE_FOLIO_SYNC_DOC, 1);
    assert.deepEqual(generation.papers.map((paper) => paper.rotation), [90]);
    assert.equal(
      await assertDisplayedWordClicks(c, generation, PDFLSCAPE_FOLIO_SYNC_DOC, /^LS-(?:TL|TR|BL|BR)$/),
      4
    );
    const matrix = c.syncTransformCache.get(`${generation.id}:1`);
    assert.ok(Array.isArray(matrix) && Math.abs(matrix[1]) > 0.9 && Math.abs(matrix[2]) > 0.9);
    assert.deepEqual(generation.syncWarnings, []);
  } finally {
    c.dispose();
  }
});

test('canonical metadata preserves every mixed-size and landscape page geometry', opts, async () => {
  const work = WORK + '-papers';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    const mixed = await c.ensure(MIXED_PAPER_DOC, 1);
    assert.equal(mixed.pageCount, 4);
    assert.equal(mixed.papers.length, mixed.pageCount);
    assert.ok(mixed.papers.every(Boolean), 'all PDF pages have geometry');
    const [defaultPage, smallPage, rotatedPage, widePage] = mixed.papers;
    assert.ok(defaultPage.w < defaultPage.h, 'default page is portrait');
    assert.ok(smallPage.w < smallPage.h, 'custom small page is portrait');
    assert.equal(smallPage.rotation, 0);
    assert.equal(rotatedPage.rotation, 90);
    assert.ok(Math.abs(rotatedPage.w - smallPage.h) < 0.01, 'rotated display width is native height');
    assert.ok(Math.abs(rotatedPage.h - smallPage.w) < 0.01, 'rotated display height is native width');
    assert.ok(widePage.w > widePage.h, 'final page keeps its distinct wide MediaBox');
    assert.ok(Math.abs(widePage.w - smallPage.w) > 200, 'physical page sizes remain distinct');
    assert.deepEqual(mixed.paper, { w: defaultPage.w, h: defaultPage.h }, 'legacy paper is page one');
    assert.deepEqual(c.info().paper, mixed.paper);
    assert.deepEqual(c.info().papers, mixed.papers);
    const rotatedSvg = await c.pageSVG(3, mixed.id);
    const svgSize = /\bwidth="([\d.]+)pt"\s+height="([\d.]+)pt"/.exec(rotatedSvg || '');
    assert.ok(svgSize, 'canonical landscape SVG exposes its viewport size');
    assert.ok(Math.abs(Number(svgSize[1]) - rotatedPage.w) < 0.01);
    assert.ok(Math.abs(Number(svgSize[2]) - rotatedPage.h) < 0.01);

    const next = await c.ensure(DOC1, 2);
    assert.notEqual(next.id, mixed.id);
    assert.deepEqual(c.generations.get(mixed.id)?.papers, mixed.papers, 'retained generation keeps its own geometry');
  } finally {
    c.dispose();
  }
});

test('canonical renderer compiles, counts pages, serves lazy page SVGs', opts, async () => {
  rmSync(WORK, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: WORK, debounceMs: 0 });
  try {
    const res = await c.ensure(DOC1, 1);
    const firstId = res.id;
    const firstPdf = res.pdf;
    const firstSynctex = res.synctex;
    assert.equal(res.pageCount, 2);
    assert.ok(res.paper && res.paper.w > 400, 'paper size parsed from MediaBox');
    const svg = await c.pageSVG(1);
    assert.ok(svg && svg.includes('<svg'), 'page 1 converts to SVG');
    assert.equal(await c.pageSVG(3), null, 'out-of-range page refused');
    assert.equal(await c.pageSVG(1, 9999), null, 'unknown compile id refused');
    const texts = await c.pageTexts();
    if (texts) assert.match(texts[0], /canonical test/);

    // Two viewers asking for the same uncached page share one pdftocairo
    // job. At the same time a new generation may compile; both old-page
    // requests must still finish against the PDF they were issued for.
    const oldPageA = c.pageSVG(2, firstId);
    const oldPageB = c.pageSVG(2, firstId);
    assert.equal(c.svgInFlight.size, 1, 'one conversion owns an id/page cache miss');

    // latest-wins scheduling: two revisions in quick succession converge
    // on the newest source while the old SVG conversion remains valid
    c.schedule(DOC1.replace('Page one', 'Page ONEEDITED'), 2);
    c.schedule(DOC1.replace('Page one', 'Page ONEFINAL'), 3);
    const [oldSvgA, oldSvgB] = await Promise.all([oldPageA, oldPageB, c.settle()]);
    assert.ok(oldSvgA.includes('<svg'));
    assert.equal(oldSvgA, oldSvgB, 'both viewers receive the same exact page');
    assert.equal(c.svgInFlight.size, 0, 'in-flight entry is removed after completion');
    assert.equal(c.info().rev, 3);
    const t2 = await c.pageTexts();
    if (t2) assert.match(t2[0], /ONEFINAL/);

    // The page that is still painted with generation 1 must resolve every
    // coordinate/text endpoint against generation 1, not generation 2.
    assert.ok(existsSync(firstPdf), 'previous PDF retained after next compile');
    if (firstSynctex) assert.ok(existsSync(firstSynctex), 'previous SyncTeX retained after next compile');
    assert.ok((await c.pageSVG(1, firstId))?.includes('<svg'), 'old page SVG remains addressable');
    const oldTexts = await c.pageTexts(firstId);
    if (oldTexts) {
      assert.match(oldTexts[0], /canonical test/);
      assert.doesNotMatch(oldTexts[0], /ONEFINAL/);
    }
    const oldBoxes = await c.pageTextBoxes(firstId);
    if (oldBoxes) assert.ok(oldBoxes[0].some((box) => /canonical/.test(box.text)));
    const oldForward = await c.forwardSyncAll({
      file: path.join(WORK, 'canon.tex'),
      line: 3,
      id: firstId,
    });
    assert.ok(oldForward.length >= 1, 'old generation forward SyncTeX resolves');
    const oldReverse = await c.reverseSync({
      page: oldForward[0].page,
      x: oldForward[0].x,
      y: oldForward[0].y,
      id: firstId,
    });
    assert.equal(oldReverse?.line, 3, 'old generation reverse SyncTeX resolves');

    // a broken source keeps the last good compile and reports the error
    c.schedule('\\documentclass{article}\\begin{document}\\errmessage{boom}\\end{document}', 4);
    await c.settle();
    assert.ok(c.info().error, 'TeX error reported');
    assert.equal(c.info().rev, 3, 'last good compile retained');

    // The history is bounded to latest + three predecessors. Advancing
    // beyond that window prunes generation 1 and all of its disk/cache data.
    for (let rev = 5; rev <= 7; rev++) {
      await c.ensure(DOC1.replace('canonical test', `generation ${rev}`), rev);
    }
    assert.equal(c.generations.size, 4, 'canonical generation history is bounded');
    assert.equal(await c.pageSVG(1, firstId), null, 'pruned SVG id is refused');
    assert.equal(await c.pageTexts(firstId), null, 'pruned text id is refused');
    assert.equal(await c.pageTextBoxes(firstId), null, 'pruned text-box id is refused');
    assert.deepEqual(await c.forwardSyncAll({ file: path.join(WORK, 'canon.tex'), line: 3, id: firstId }), []);
    assert.equal(await c.reverseSync({ page: 1, x: 100, y: 100, id: firstId }), null);
    assert.equal(existsSync(firstPdf), false, 'prune removes the retired PDF');
    if (firstSynctex) assert.equal(existsSync(firstSynctex), false, 'prune removes retired SyncTeX');

    const beforeReset = [...c.generations.values()].flatMap((generation) =>
      [generation.pdf, generation.synctex].filter(Boolean));
    await c.resetDocument(WORK);
    assert.equal(c.generations.size, 0);
    assert.equal(c.svgCache.size, 0);
    assert.equal(c.textCache.size, 0);
    assert.equal(c.textBoxCache.size, 0);
    assert.equal(c.syncTransformCache.size, 0);
    assert.equal(c.syncTransformInFlight.size, 0);
    assert.ok(beforeReset.every((file) => !existsSync(file)), 'reset removes every retained generation');

    const afterReset = await c.ensure(DOC1, 8);
    assert.ok(existsSync(afterReset.pdf));
    c.dispose();
    assert.equal(existsSync(afterReset.pdf), false, 'dispose removes the retained PDF');
    if (afterReset.synctex) assert.equal(existsSync(afterReset.synctex), false, 'dispose removes retained SyncTeX');
    assert.equal(c.generations.size, 0);
  } finally {
    c.dispose();
  }
});

// ------------------------------------------------- engine opaque fallback

test('unsafe preamble demotes to opaque and still renders via canonical', opts, async () => {
  const eng = new CheckpointEngine({ workDir: WORK + '-opq' });
  try {
    const r = await eng.open(
      [
        '\\documentclass{article}',
        '\\usepackage{everypage}',
        '\\begin{document}',
        'Opaque mode document body.',
        '\\end{document}',
        '',
      ].join('\n')
    );
    assert.equal(r.mode, 'opaque');
    // the baseline open scheduled before its gate still starts at the
    // display cadence once the document turned out to be opaque
    assert.ok(eng.canonical.running || eng.canonical.timerDueAt - Date.now() <= eng.canonical.displayDebounceMs + 50,
      'the opaque display compile is not held for the structured baseline debounce');
    assert.ok(r.modeReasons.some((x) => x.includes('everypage')), 'reason names the package');
    assert.equal(eng.getDisplayLists().length, 0, 'no provisional pages in opaque mode');
    assert.ok(
      eng.getDOM().blocks.some((block) =>
        block.editRegions?.some((region) => region.value === 'Opaque mode document body.')
      ),
      'canonical-only pages retain direct-edit source regions'
    );
    await eng.canonical.settle();
    const info = eng.canonical.info();
    assert.equal(info.error, null);
    assert.equal(info.pageCount, 1);
    assert.equal(info.rev, eng.srcRev, 'canonical caught up with the source');
    const svg = await eng.canonical.pageSVG(1);
    assert.ok(svg && svg.includes('<svg'), 'exact page served');
  } finally {
    await eng.close();
  }
});

test('mixed page size and rotation use the exact direct-edit coordinate path', opts, async () => {
  const work = WORK + '-mixed-coordinate-opaque';
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work });
  try {
    const report = await eng.open(OPAQUE_MIXED_COORD_DOC);
    assert.equal(report.mode, 'opaque');
    assert.ok(report.modeReasons.some((reason) => reason.includes('paper size')));
    assert.equal(eng.getDisplayLists().length, 0, 'no single-geometry provisional hit map is exposed');
    const regions = eng.getDOM().blocks.flatMap((block) => block.editRegions ?? []);
    assert.ok(regions.some((region) => region.value.includes('Small editable target.')));
    assert.ok(regions.some((region) => region.value.includes('Rotated editable target.')));

    await eng.canonical.settle();
    const generation = eng.canonical.last;
    assert.equal(generation.pageCount, 3);
    assert.ok(generation.papers[1].w < generation.papers[0].w, 'second page keeps its smaller MediaBox');
    assert.equal(generation.papers[2].rotation, 90, 'third page keeps its displayed rotation');
    const pages = await eng.canonical.pageTextBoxes(generation.id);
    for (const [pageIndex, label] of [[1, 'Small'], [2, 'Rotated']]) {
      const word = pages[pageIndex].find((item) => item.text === label);
      assert.ok(word, `${label} has a displayed canonical word box`);
      const hit = await eng.canonical.reverseSync({
        page: pageIndex + 1,
        x: (word.left + word.right) / 2,
        y: (word.top + word.bottom) / 2,
        id: generation.id,
      });
      assert.ok(hit, `${label} plain-click point reverse maps through the pinned generation`);
      assert.equal(OPAQUE_MIXED_COORD_DOC.split('\n')[hit.line - 1], `${label} editable target.`);
    }
  } finally {
    await eng.close();
  }
});

test('canonical arrival dynamically demotes indirect mixed geometry missed by source scanning', opts, async () => {
  const bounds = /\\begin\{document\}/.exec(INDIRECT_MIXED_COORD_DOC).index;
  assert.equal(
    classifyDocument(INDIRECT_MIXED_COORD_DOC.slice(0, bounds), INDIRECT_MIXED_COORD_DOC.slice(bounds)).safe,
    true,
    'fixture deliberately evades the static primitive spelling gate'
  );
  const work = WORK + '-mixed-coordinate-dynamic';
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work });
  const arrivals = [];
  try {
    const report = await eng.open(INDIRECT_MIXED_COORD_DOC);
    assert.equal(report.mode, 'structured', 'resident renderer starts before exact geometry is known');
    eng.onCanonical = (info) => arrivals.push({ info, mode: eng.mode });
    await eng.canonical.settle();
    assert.equal(eng.mode, 'opaque');
    assert.equal(eng.getDisplayLists().length, 0, 'mismatched provisional pages are removed');
    assert.ok(eng.modeReasons.some((reason) => /page 2 is/.test(reason)));
    assert.equal(arrivals.at(-1)?.mode, 'opaque', 'client is notified only after the fail-closed mode switch');
    assert.deepEqual(arrivals.at(-1)?.info.modeReasons, eng.modeReasons);
  } finally {
    await eng.close();
  }
});

test('canonical arrival dynamically demotes indirect page rotation missed by source scanning', opts, async () => {
  const bounds = /\\begin\{document\}/.exec(INDIRECT_ROTATED_COORD_DOC).index;
  assert.equal(
    classifyDocument(INDIRECT_ROTATED_COORD_DOC.slice(0, bounds), INDIRECT_ROTATED_COORD_DOC.slice(bounds)).safe,
    true,
    'fixture deliberately evades the static primitive spelling gate'
  );
  const work = WORK + '-rotated-coordinate-dynamic';
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work });
  const arrivals = [];
  try {
    const report = await eng.open(INDIRECT_ROTATED_COORD_DOC);
    assert.equal(report.mode, 'structured', 'resident renderer starts before exact rotation is known');
    eng.onCanonical = (info) => arrivals.push({ info, mode: eng.mode });
    await eng.canonical.settle();
    assert.equal(eng.mode, 'opaque');
    assert.equal(eng.getDisplayLists().length, 0, 'rotated provisional pages are removed');
    assert.ok(eng.modeReasons.some((reason) => /page 2 has \/Rotate 90/.test(reason)));
    assert.equal(arrivals.at(-1)?.mode, 'opaque', 'client is notified only after the fail-closed mode switch');
    assert.deepEqual(arrivals.at(-1)?.info.modeReasons, eng.modeReasons);
  } finally {
    await eng.close();
  }
});

test('a broken preamble is not fatal: open resolves in opaque mode', opts, async () => {
  const eng = new CheckpointEngine({ workDir: WORK + '-broken' });
  try {
    const r = await eng.open(
      '\\documentclass{article}\n\\usepackage{package-that-does-not-exist-xyz}\n\\begin{document}\nhi\n\\end{document}\n'
    );
    assert.equal(r.mode, 'opaque');
    assert.ok(r.modeReasons.length >= 1);
    await eng.canonical.settle();
    assert.ok(eng.canonical.info().error, 'the real TeX error is surfaced');

    // fixing the preamble promotes back to structured
    const src = eng.getSource();
    const bad = '\\usepackage{package-that-does-not-exist-xyz}\n';
    const i = src.indexOf(bad);
    const r2 = await eng.edit(i, i + bad.length, '');
    assert.equal(r2.mode, 'structured', 'recovered after the fix');
    assert.ok(r2.stats.pageCount >= 1);
  } finally {
    await eng.close();
  }
});

// ------------------------------------------------- structured convergence

test('\\includepdf stays structured: the block rescues, the document does not demote', opts, async () => {
  const work = WORK + '-incpdf';
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  // build a one-page pdf to include
  writeFileSync(
    path.join(work, 'inc.tex'),
    '\\documentclass{article}\\begin{document}FOREIGN PAGE\\end{document}\n'
  );
  await promisify(execFile)('lualatex', ['-interaction=nonstopmode', 'inc.tex'], {
    cwd: work,
    timeout: 120_000,
  });
  assert.ok(existsSync(path.join(work, 'inc.pdf')), 'fixture pdf built');
  const eng = new CheckpointEngine({ workDir: work, docDir: work });
  try {
    const r = await eng.open(
      [
        '\\documentclass{article}',
        '\\usepackage{pdfpages}',
        '\\begin{document}',
        '',
        'Text before the foreign pages.',
        '',
        '\\includepdf[pages=1]{inc.pdf}',
        '',
        'Text after the foreign pages.',
        '',
        '\\end{document}',
        '',
      ].join('\n')
    );
    assert.equal(r.mode, 'structured', `stays structured (${r.modeReasons?.join('; ')})`);
    // first-ever rescues land through the async pump (placeholder at open)
    await drain(eng);
    const blk = eng.blocks.find((b) => /includepdf/.test(b.text));
    assert.ok(blk?.rescued, 'the \\includepdf block took the exact-render rescue');
    assert.ok(eng.pages.length >= 2, `foreign page paginates (got ${eng.pages.length})`);
  } finally {
    await eng.close();
  }
});

test('structured docs converge: canonical matches the current source after edits', opts, async () => {
  const eng = new CheckpointEngine({ workDir: WORK + '-conv' });
  try {
    const r = await eng.open(
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '',
        'Structured convergence test one.',
        '',
        'Structured paragraph two with \\emph{emphasis}.',
        '',
        '\\end{document}',
        '',
      ].join('\n')
    );
    assert.equal(r.mode, 'structured');
    assert.ok(r.stats.pageCount >= 1);
    await eng.canonical.settle();
    assert.equal(eng.canonical.info().rev, eng.srcRev);
    assert.equal(eng.mode, 'structured', 'plain article keeps the live structured renderer');
    const initialPaper = eng.canonical.info().papers[0];
    assert.ok(Math.abs(eng.geometry.paperwidth - initialPaper.w) < 0.5,
      `LuaTeX page width ${eng.geometry.paperwidth} matches canonical ${initialPaper.w}`);
    assert.ok(Math.abs(eng.geometry.paperheight - initialPaper.h) < 0.5,
      `LuaTeX page height ${eng.geometry.paperheight} matches canonical ${initialPaper.h}`);

    const idx = eng.getSource().indexOf('one');
    const r2 = await eng.edit(idx, idx + 3, 'ONEDITED');
    assert.equal(r2.mode, 'structured');
    assert.ok(r2.canonical, 'report carries canonical state');
    await eng.canonical.settle();
    const info = eng.canonical.info();
    assert.equal(info.rev, eng.srcRev, 'canonical converged to the edited source');
    assert.equal(info.error, null);
    assert.equal(eng.mode, 'structured');
    const texts = await eng.canonical.pageTexts();
    if (texts) assert.match(texts[0], /ONEDITED/);

    // export = the canonical bytes (cached, source unchanged)
    const pdf = await eng.exportPDF();
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  } finally {
    await eng.close();
  }
});

// ---------------------------------------------- incremental pagination

test('incremental pagination matches a from-scratch build after edits', opts, async () => {
  const DEMO = (await import('node:fs')).readFileSync(
    new URL('../samples/demo-lua.tex', import.meta.url), 'utf8');
  const eng = new CheckpointEngine({ workDir: WORK + '-incr' });
  const pageSig = (e) =>
    e.pages.map((p) =>
      (p.draw ?? [])
        .map((d) => `${d.y.toFixed(1)}:${(d.u.h ?? 0).toFixed(1)}:${(d.u.d ?? 0).toFixed(1)}`)
        .join('|')
    );
  try {
    await eng.open(DEMO);
    // a sequence of shape-changing edits: grow a paragraph, add an
    // equation (renumbers downstream), then delete the insertion
    const i1 = eng.getSource().indexOf('Edit any word');
    await eng.edit(i1, i1, 'Extra sentence to change line breaking and page fill. ');
    const i2 = eng.getSource().indexOf('\\begin{equation}');
    await eng.edit(i2, i2, '\\begin{equation}q^2=2\\end{equation}\n\n');
    const src2 = eng.getSource();
    const ins = '\\begin{equation}q^2=2\\end{equation}\n\n';
    const i3 = src2.indexOf(ins);
    await eng.edit(i3, i3 + ins.length, '');
    const incremental = pageSig(eng);

    // a fresh engine on the SAME final source paginates from scratch
    const eng2 = new CheckpointEngine({ workDir: WORK + '-incr2' });
    try {
      await eng2.open(eng.getSource());
      const fresh = pageSig(eng2);
      assert.equal(incremental.length, fresh.length, 'page counts match');
      for (let n = 0; n < fresh.length; n++) {
        assert.equal(incremental[n], fresh[n], `page ${n + 1} layout matches`);
      }
    } finally {
      await eng2.close();
    }
  } finally {
    await eng.close();
  }
});

// ------------------------------------------ content identity (issue #52, D)
//
// A child-file edit advances the canonical input epoch. Restoring the child to
// the bytes the last generation was compiled from must rebind that generation
// to the current revision at once (so the next anchor anywhere in the document
// has canonical.rev === srcRev) instead of waiting for a full recompile.

const IDENTITY_ROOT = [
  '\\documentclass{article}',
  '\\begin{document}',
  'Root paragraph.',
  '',
  '\\input{chapter}',
  '\\end{document}',
  '',
].join('\n');

function identityFixture(name) {
  const work = WORK + name;
  rmSync(work, { recursive: true, force: true });
  const docDir = path.join(work, 'doc');
  const overlayDir = path.join(work, 'overlay');
  const canonDir = path.join(work, 'canon');
  for (const dir of [docDir, overlayDir, canonDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(docDir, 'chapter.tex'), 'Chapter text A.\n');
  return { work, docDir, overlayDir, canonDir };
}

async function untilRunning(c, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!c.running) {
    if (Date.now() > deadline) throw new Error('compile did not start');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('forward SyncTeX follows the retained generation across overlay creation and removal', opts, async () => {
  const { work, docDir, overlayDir, canonDir } = identityFixture('-retained-overlay');
  const project = path.join(work, 'project-link');
  const buffers = path.join(work, 'overlay-link');
  symlinkSync(docDir, project);
  symlinkSync(overlayDir, buffers);
  const c = new CanonicalRenderer({ workDir: canonDir, debounceMs: 0 });
  try {
    await c.resetDocument(project, buffers);
    const child = path.join(project, 'chapter.tex');
    const overlay = path.join(buffers, 'chapter.tex');
    const first = await c.ensure(IDENTITY_ROOT, 1);
    writeFileSync(overlay, 'Edited child text.\n');
    c.invalidateInputs({ changed: [child] });
    assert.ok((await c.forwardSyncAll({ file: overlay, line: 1, id: first.id })).length);

    const second = await c.ensure(IDENTITY_ROOT, 2);
    assert.notEqual(second.id, first.id);
    assert.match((await c.pageTexts(second.id)).join(' '), /Edited child text/);
    rmSync(overlay);
    c.invalidateInputs({ removed: [child] });
    assert.ok((await c.forwardSyncAll({ file: child, line: 1, id: second.id })).length);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('content identity: a child restored to its compiled bytes rebinds the last generation', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-identity');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  const results = [];
  c.onResult = (info) => results.push({ id: info.id, rev: info.rev, rebound: info.rebound });
  try {
    const gen = await c.ensure(IDENTITY_ROOT, 1);
    const child = path.join(c.docDir, 'chapter.tex');
    const overlay = path.join(c.overlayDir, 'chapter.tex');
    assert.ok(gen.inputManifest instanceof Map, 'the recorder file list yields an input manifest');
    assert.equal(gen.inputManifest.get(child), createHash('sha256').update('Chapter text A.\n').digest('hex'),
      'the manifest hashes the child bytes LuaLaTeX read');
    assert.ok(![...gen.inputManifest.keys()].some((file) => file.endsWith('canon.tex')), 'the root is not an input');
    assert.ok(![...gen.inputManifest.keys()].some((file) => /texmf/.test(file)), 'system files are not tracked');

    // an unsaved child edit: not the compiled content, a compile is queued
    writeFileSync(overlay, 'Chapter text AQ.\n');
    c.invalidateInputs({ changed: [child] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false);
    c.schedule(IDENTITY_ROOT, 2);
    assert.equal(c.pendingJob?.rev, 2);
    assert.equal(c.info().rev, 1);

    // the edit is undone: the generation is the exact compile of revision 3
    writeFileSync(overlay, 'Chapter text A.\n');
    c.invalidateInputs({ changed: [child] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), true, 'restored bytes match the manifest');
    results.length = 0;
    c.schedule(IDENTITY_ROOT, 3);
    assert.equal(c.pendingJob, null, 'no compile is queued for compiled content');
    assert.equal(c.timer, null);
    assert.equal(c.info().id, gen.id);
    assert.equal(c.info().rev, 3, 'rebound synchronously to the current revision');
    assert.equal(c.info().rebound, 1);
    assert.equal(gen.inputEpoch, c.inputEpoch, 'the generation now owns the current input epoch');
    assert.deepEqual(results, [{ id: gen.id, rev: 3, rebound: 1 }], 'observers see the rebound revision');
    const certificate = c.generationCertificate();
    assert.equal(certificate.rev, 3);
    assert.equal(certificate.inputEpoch, c.inputEpoch);
    await c.settle();
    assert.equal(c.info().rev, 3);
    assert.equal(c.info().error, null);
    assert.equal(c.generations.size, 1, 'nothing was compiled');

    // effective bytes follow TeX's search order: overlay first, then disk
    writeFileSync(child, 'Chapter text B.\n');
    c.invalidateInputs({ changed: [child] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), true, 'disk is shadowed by the overlay');
    rmSync(overlay);
    c.invalidateInputs({ removed: [child] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false, 'without the overlay TeX would read B');
    writeFileSync(child, 'Chapter text A.\n');
    c.invalidateInputs({ changed: [child] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), true);

    // fail closed: a change outside the compile's inputs, or an unknown set
    c.invalidateInputs({ changed: [path.join(c.docDir, 'never-read.tex')] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false, 'a path this compile never read is unprovable');
    c.schedule(IDENTITY_ROOT, 4);
    assert.equal(c.pendingJob?.rev, 4, 'unprovable inputs compile again');
    await c.settle();
    assert.equal(c.info().rev, 4);
    assert.notEqual(c.info().id, gen.id, 'a real compile produced the next generation');
    c.invalidateInputs({ unknown: true });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false, 'an unknown change set is unprovable');
    c.invalidateInputs();
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false);
  } finally {
    c.dispose();
  }
});

test('undo and redo after a completed child compile restore the exact retained PDF and source map', opts, async () => {
  const { work, docDir, overlayDir, canonDir } = identityFixture('-undo-completed-child');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir });
  const child = path.join(docDir, 'chapter.tex');
  const overlay = path.join(overlayDir, 'chapter.tex');
  try {
    const first = await c.ensure(IDENTITY_ROOT, 1);
    const expanded = 'Chapter text A.\\newpage Page two.\n';
    writeFileSync(overlay, expanded);
    c.invalidateInputs({ changed: [child] });
    const second = await c.ensure(IDENTITY_ROOT, 2);
    assert.equal(second.pageCount, 2);
    const expectedPDF = readFileSync(first.pdf);
    const expectedMap = readFileSync(first.synctex);
    rmSync(overlay);
    c.invalidateInputs({ removed: [overlay] });
    c.schedule(IDENTITY_ROOT, 3);
    const undo = c.last;
    assert.ok(undo.id > second.id);
    assert.equal(undo.rev, 3);
    assert.equal(undo.pageCount, 1);
    assert.equal(c.pendingJob, null);
    assert.deepEqual(readFileSync(undo.pdf), expectedPDF);
    assert.deepEqual(readFileSync(undo.synctex), expectedMap);
    assert.equal(first.rev, 1, 'old reader still references its own revision');

    writeFileSync(overlay, expanded);
    c.invalidateInputs({ changed: [overlay] });
    c.schedule(IDENTITY_ROOT, 4);
    assert.ok(c.last.id > undo.id);
    assert.equal(c.last.pdfHash, second.pdfHash);
    assert.equal(c.last.synctexHash, second.synctexHash);
    assert.equal(c.pendingJob, null);

    // Even exact root/child bytes cannot identify a revision after an
    // unknown resource change (for example a regenerated bibliography).
    rmSync(overlay);
    c.invalidateInputs({ unknown: true });
    c.schedule(IDENTITY_ROOT, 5);
    assert.equal(c.pendingJob?.rev, 5);
    assert.equal(c.last.rev, 4);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('a same-size input saved with the original timestamp invalidates retained paper', opts, async () => {
  const { work, docDir, overlayDir, canonDir } = identityFixture('-retained-timestamp');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir });
  const file = path.join(docDir, 'chapter.tex');
  const timestamp = new Date('2025-03-12T12:00:00Z');
  try {
    utimesSync(file, timestamp, timestamp);
    await c.ensure(IDENTITY_ROOT, 1);
    writeFileSync(file, 'Chapter text B.\n');
    utimesSync(file, timestamp, timestamp);
    c.invalidateInputs({ changed: [file] });
    assert.equal(c.sourceMatches(IDENTITY_ROOT), false);
    c.schedule(IDENTITY_ROOT, 2);
    assert.equal(c.pendingJob?.rev, 2);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('content identity: a root round-trip during a compile rebinds and retires the stale compile', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-identity-stale');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    const gen = await c.ensure(IDENTITY_ROOT, 1);
    const edited = IDENTITY_ROOT.replace('Root paragraph.', 'Root paragraph edited.');
    c.schedule(edited, 2);
    const settled = c.settle();
    await untilRunning(c);
    assert.equal(c.runningJob?.rev, 2);
    // the edit is undone while revision 2 compiles: revision 3 is compiled
    // content, and the running compile's result must not move canonical back
    c.schedule(IDENTITY_ROOT, 3);
    assert.equal(c.info().id, gen.id);
    assert.equal(c.info().rev, 3);
    await settled;
    assert.equal(c.info().id, gen.id, 'the stale compile did not replace the rebound generation');
    assert.equal(c.info().rev, 3);
    assert.equal(c.info().error, null, 'a retired compile is not an error');
    assert.deepEqual([...c.generations.values()].map((g) => g.rev), [3], 'revision 2 never registered');
  } finally {
    c.dispose();
  }
});

const MULTI_PASS_ROOT = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\tableofcontents',
  '\\section{First}',
  'Body one.',
  '\\newpage',
  '\\section{Second}',
  'Body two.',
  '\\end{document}',
  '',
].join('\n');

test('scheduled compiles yield between passes to a newer revision', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-passes');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    const gen = await c.ensure(MULTI_PASS_ROOT, 1);
    assert.ok(gen.passes >= 2, `table of contents needs a second pass (got ${gen.passes})`);
    // a heading edit rewrites the table of contents: revision 2 needs a
    // second pass, and a fixpoint reached in one pass is published as usual
    c.schedule(MULTI_PASS_ROOT.replace('\\section{First}', '\\section{First, revised}'), 2);
    const settled = c.settle();
    await untilRunning(c);
    assert.equal(c.runningJob?.rev, 2);
    // a newer edit lands during pass one of revision 2
    const newest = MULTI_PASS_ROOT.replace('Body two.', 'Body two, newest.');
    c.schedule(newest, 3);
    await settled;
    assert.equal(c.info().rev, 3, 'converged on the newest revision');
    assert.equal(c.info().error, null);
    assert.deepEqual([...c.generations.values()].map((g) => g.rev), [1, 3],
      'the superseded revision 2 was abandoned after its pass instead of published');
    const texts = await c.pageTexts();
    if (texts) assert.match(texts.join('\n'), /Body two, newest/);
  } finally {
    c.dispose();
  }
});

test('authority staleness: an overdue compile lands and paces edits received during its passes', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-authority-starved');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, maxStaleMs: 0 });
  try {
    await c.ensure(MULTI_PASS_ROOT, 1);
    c.lastEndAt = Date.now() - c.last.ms * c.cooldownFactor - 1000;
    c.schedule(MULTI_PASS_ROOT.replace('\\section{First}', '\\section{First, revised}'), 2);
    await untilRunning(c);
    assert.equal(c.runningJob?.rev, 2, 'the stale deadline starts work without idle');
    c.schedule(MULTI_PASS_ROOT.replace('Body two.', 'Body two, newer.'), 3);
    const firstPendingAt = c.pendingJob.staleSince;
    await new Promise((resolve) => setTimeout(resolve, 20));
    c.schedule(MULTI_PASS_ROOT.replace('Body two.', 'Body two, newest.'), 4);
    const deadline = Date.now() + 20_000;
    while (c.running || c.last.rev < 2) {
      assert.ok(Date.now() < deadline, 'the overdue multi-pass compile must finish');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(c.last.rev, 2, 'new edits do not discard the overdue snapshot');
    assert.ok(c.last.passes >= 2, 'the changed TOC converged across passes');
    assert.equal(c.authorityStaleSince, firstPendingAt, 'landing retains the oldest still-uncompiled edit');
    assert.equal(c.pendingJob.rev, 4);
    assert.equal(c.pendingJob.staleSince, firstPendingAt, 'replacement did not restart the next deadline');
    assert.ok(c.last.settledPassMs > 0 && c.last.settledPassMs < c.last.ms, 'the last pass alone is known too');
    const cooldown = Math.max(c.last.settledPassMs * c.cooldownFactor, c.last.ms);
    assert.ok(c.timerDueAt >= c.lastEndAt + cooldown - 1, 'the pending timer uses the just-finished compile cost');
    await c.settle();
    assert.equal(c.last.rev, 4);
    assert.equal(c.authorityStaleSince, null, 'current canonical paper clears the stale clock');
  } finally {
    c.dispose();
  }
});

test('display cadence: continuous edits keep the first due time instead of re-arming it', () => {
  const work = WORK + '-display-cadence';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0, displayDebounceMs: 300, maxStaleMs: 60_000 });
  try {
    // A landed generation makes later revisions ordinary (non-baseline) work.
    c.last = { id: 1, rev: 1, ms: 50, inputEpoch: c.inputEpoch };
    c.lastEndAt = Date.now() - 10_000;
    c.pressure = 'display';
    c.schedule(DOC1.replace('Page one', 'Edit a'), 2);
    const due = c.timerDueAt;
    assert.ok(due > Date.now(), 'the first edit arms the display debounce');
    // Keystrokes every few ms: the due time must not move later.
    for (let rev = 3; rev < 8; rev++) c.schedule(DOC1.replace('Page one', `Edit ${rev}`), rev);
    assert.equal(c.timerDueAt, due, 'later edits keep the earliest due time');
    assert.equal(c.pendingJob.rev, 7, 'the timer compiles the newest pending source');

    // Authority mode stays an idle gate: every edit pushes the compile back.
    c.pressure = 'authority';
    clearTimeout(c.timer); c.timer = null; c.pendingJob = null;
    c.schedule(DOC1.replace('Page one', 'Quiet a'), 8);
    const idleDue = c.timerDueAt;
    const spin = Date.now() + 5; while (Date.now() < spin) { /* let the clock move */ }
    c.schedule(DOC1.replace('Page one', 'Quiet b'), 9);
    assert.ok(c.timerDueAt > idleDue, 'authority re-arms on every edit');
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('display starvation: a stale display paper lets a compile finish instead of yielding to newer edits', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-display-starved');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0, displayDebounceMs: 0, displayMaxWaitMs: 0 });
  try {
    const gen = await c.ensure(MULTI_PASS_ROOT, 1);
    assert.ok(gen.passes >= 2, `table of contents needs a second pass (got ${gen.passes})`);
    c.pressure = 'display';
    c.schedule(MULTI_PASS_ROOT.replace('\\section{First}', '\\section{First, revised}'), 2);
    await untilRunning(c);
    assert.equal(c.runningJob?.rev, 2);
    // A newer edit lands during pass one; the paper is already past its
    // staleness budget, so revision 2 is published rather than abandoned.
    c.schedule(MULTI_PASS_ROOT.replace('Body two.', 'Body two, newest.'), 3);
    await c.settle();
    const revs = [...c.generations.values()].map((g) => g.rev);
    assert.ok(revs.includes(2), `revision 2 landed while edits kept coming (generations ${revs})`);
    assert.equal(c.info().rev, 3, 'and the newest edit followed it');
  } finally {
    c.dispose();
  }
});

test('demanded paper: a viewer that keeps demanding while typing goes on gets canonical within the resident grace', opts, async () => {
  const work = WORK + '-demand-cadence';
  rmSync(work, { recursive: true, force: true });
  // The resident exact pixels never arrive while edits keep coming (a page
  // waiting on a stale chunk); the viewer demands every revision it gets.
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0, displayDebounceMs: 50,
    residentDisplayState: () => ({ pending: true }) });
  try {
    await c.ensure(DOC1, 1);
    c.lastEndAt = Date.now() - 60_000;
    const t0 = Date.now();
    // A keystroke every 150 ms used to restart the 2 s grace (and the idle
    // gate) each time, and renewed the shipping foreground lease the demanded
    // compile yielded to, so no compile started until the hands stopped.
    for (let rev = 2; !c.running && Date.now() - t0 < 4000; rev++) {
      c.deferAuthority(900);
      c.schedule(DOC1.replace('Page one', `Typed ${rev}`), rev);
      assert.deepEqual(c.requestDisplay(rev, 0, { demandId: `viewer-${rev}` }), { accepted: true, duplicate: false });
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(c.running, 'canonical started while the edits kept coming');
    assert.ok(Date.now() - t0 < 3000, `within the grace of the first demand (${Date.now() - t0} ms)`);
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('demanded paper: a revision the viewer lets pass undemanded returns canonical to the idle gate', async () => {
  const work = WORK + '-demand-released';
  rmSync(work, { recursive: true, force: true });
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0, idleMs: 30_000, displayDebounceMs: 50,
    residentDisplayState: () => ({ pending: true }) });
  try {
    c.last = { id: 1, rev: 1, ms: 50, inputEpoch: c.inputEpoch };
    c.lastEndAt = Date.now() - 60_000;
    c.schedule(DOC1.replace('Page one', 'Blocked'), 2);
    c.requestDisplay(2, 0, { demandId: 'viewer-2' });
    assert.notEqual(c.info().viewerWaitingMs, null, 'the demand starts the viewer wait');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The next revision's pages painted from resident ink: no demand follows.
    c.schedule(DOC1.replace('Page one', 'Painted'), 3);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(c.info().viewerWaitingMs, null, 'the wait ends without a renewed demand');
    assert.equal(c.running, null, 'no compile started for the undemanded revision');
    assert.ok(c.info().scheduledInMs > 10_000, 'it waits out the authority idle gate again');
  } finally {
    c.dispose();
    rmSync(work, { recursive: true, force: true });
  }
});

test('Build seeds let the first post-Build canonical reach its fixpoint in one pass', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-build-seeds');
  writeFileSync(path.join(docDir, 'main.tex'), MULTI_PASS_ROOT);
  // a real Build of the same source: converged aux/toc plus PDF and SyncTeX
  await promisify(execFile)('lualatex', ['-synctex=1', '-interaction=nonstopmode', 'main.tex'], { cwd: docDir, timeout: 120_000 });
  await promisify(execFile)('lualatex', ['-synctex=1', '-interaction=nonstopmode', 'main.tex'], { cwd: docDir, timeout: 120_000 });
  const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const seedFiles = { aux: readFileSync(path.join(docDir, 'main.aux'), 'utf8'), toc: readFileSync(path.join(docDir, 'main.toc'), 'utf8') };
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    const lease = c.acquireBuildLease('build:seed', 60_000);
    c.schedule(MULTI_PASS_ROOT, 1);
    const prepared = await c.prepareBuildGeneration({
      requestId: 'build:seed', token: lease.token, source: MULTI_PASS_ROOT, rev: 1,
      pdf: path.join(docDir, 'main.pdf'), pdfHash: sha(path.join(docDir, 'main.pdf')),
      synctex: path.join(docDir, 'main.synctex.gz'), synctexHash: sha(path.join(docDir, 'main.synctex.gz')),
      syncInputMap: [{ logicalPath: path.join(c.workDir, 'canon.tex'), recordedPath: path.join(docDir, 'main.tex') }],
      seedFiles,
    });
    const build = await c.commitBuildGeneration(prepared, MULTI_PASS_ROOT, 1);
    c.releaseBuildLease('build:seed', lease.token);
    assert.equal(c.info().id, build.id);
    // a body edit after the Build: the seeded toc is already right
    c.schedule(MULTI_PASS_ROOT.replace('Body one.', 'Body one, revised.'), 2);
    await c.settle();
    assert.equal(c.info().rev, 2);
    assert.equal(c.info().error, null);
    assert.equal(c.info().passes, 1, 'the seeded aux family is the fixpoint of a body edit');
  } finally {
    c.dispose();
  }
});

test('a reopened project starts its first compile from the aux family its last compile converged on', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-project-seeds');
  const first = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    assert.equal(first.restoreProjectSeeds('main.tex', MULTI_PASS_ROOT), false, 'nothing kept for a new project');
    const gen = await first.ensure(MULTI_PASS_ROOT, 1);
    assert.ok(gen.passes >= 2, `table of contents needs a second pass (got ${gen.passes})`);
  } finally {
    first.dispose();
  }
  const edited = MULTI_PASS_ROOT.replace('Body one.', 'Body one, revised.');
  // another main file of the same folder, a Build import, another preamble: nothing placed
  const other = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    assert.equal(other.restoreProjectSeeds('main.tex', edited, { place: false }), false);
    assert.equal(existsSync(path.join(other.workDir, 'canon.aux')), false, 'a Build import keeps its own seeds');
    assert.equal(other.restoreProjectSeeds('other.tex', edited), false);
    assert.equal(existsSync(path.join(other.workDir, 'canon.aux')), false, 'another main file has its own aux');
    const repackaged = edited.replace('\\begin{document}', '\\usepackage{xcolor}\n\\begin{document}');
    assert.equal(other.restoreProjectSeeds('main.tex', repackaged), false);
    assert.equal(existsSync(path.join(other.workDir, 'canon.aux')), false, 'aux from another preamble stays out');
  } finally {
    other.dispose();
  }
  // the next engine process: same workDir, fresh renderer, no generation
  const reopened = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    assert.equal(reopened.restoreProjectSeeds('main.tex', edited), true);
    reopened.schedule(edited, 1);
    await reopened.settle();
    assert.equal(reopened.info().error, null);
    assert.equal(reopened.info().passes, 1, 'the kept aux family is the fixpoint of a body edit');
    const texts = await reopened.pageTexts();
    if (texts) assert.match(texts.join('\n'), /Body one, revised/);
  } finally {
    reopened.dispose();
  }
});

test('a first compile that fails on kept aux forgets it and compiles from nothing', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-project-seeds-bad');
  const first = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    first.restoreProjectSeeds('main.tex', MULTI_PASS_ROOT);
    await first.ensure(MULTI_PASS_ROOT, 1);
  } finally {
    first.dispose();
  }
  // a package that wrote the kept aux is gone from the TeX tree: its macro
  // is undefined when the aux is read and -halt-on-error stops the run
  const seedDir = path.join(realpathSync(canonDir), 'aux-seeds');
  const [seedFile] = readdirSync(seedDir);
  const stored = JSON.parse(readFileSync(path.join(seedDir, seedFile), 'utf8'));
  stored.seeds.aux = `\\tdomSeedTestUndefinedMacro{x}\n${stored.seeds.aux}`;
  writeFileSync(path.join(seedDir, seedFile), JSON.stringify(stored));
  const reopened = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    assert.equal(reopened.restoreProjectSeeds('main.tex', MULTI_PASS_ROOT), true);
    reopened.schedule(MULTI_PASS_ROOT, 1);
    await reopened.settle();
    assert.equal(reopened.info().error, null, 'the retry without the kept aux succeeded');
    assert.equal(reopened.info().rev, 1);
    assert.ok(reopened.info().passes >= 2, 'the retry ran the fixpoint from nothing');
    const again = JSON.parse(readFileSync(path.join(seedDir, seedFile), 'utf8'));
    assert.doesNotMatch(again.seeds.aux, /tdomSeedTestUndefinedMacro/, 'the bad aux was replaced by the good compile');
  } finally {
    reopened.dispose();
  }
});

test('an \\include project keeps no aux seeds', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-project-seeds-include');
  writeFileSync(path.join(docDir, 'part.tex'), '\\section{Included}\nIncluded body.\n');
  const root = MULTI_PASS_ROOT.replace('Body two.', 'Body two.\n\\include{part}');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0 });
  try {
    c.restoreProjectSeeds('main.tex', root);
    const gen = await c.ensure(root, 1);
    assert.equal(c.info().error, null);
    assert.ok(gen.passes >= 2);
    const seedDir = path.join(realpathSync(canonDir), 'aux-seeds');
    for (const name of existsSync(seedDir) ? readdirSync(seedDir) : []) {
      const stored = JSON.parse(readFileSync(path.join(seedDir, name), 'utf8'));
      assert.equal(stored.seeds, undefined, 'child aux files are outside the pass loop\'s fixpoint check');
    }
  } finally {
    c.dispose();
  }
});

test('schedule() of the revision already compiling adds no second compile, except for a Build lease', opts, async () => {
  const { docDir, overlayDir, canonDir } = identityFixture('-same-rev');
  const c = new CanonicalRenderer({ workDir: canonDir, docDir, overlayDir, debounceMs: 0, idleMs: 0 });
  const results = [];
  c.onResult = (info) => results.push(info.rev);
  try {
    c.schedule(MULTI_PASS_ROOT, 1);
    await untilRunning(c);
    c.schedule(MULTI_PASS_ROOT, 1);
    assert.equal(c.pendingJob, null, 'the running compile covers the same revision and bytes');
    await c.settle();
    assert.equal(c.info().rev, 1);
    assert.equal(c.generations.size, 1);
    // the open's own schedule() after the baseline landed only rebinds, and
    // announces the generation again for the arrival hooks at this revision
    const announced = results.length;
    c.schedule(MULTI_PASS_ROOT, 1);
    assert.equal(c.pendingJob, null);
    assert.equal(c.running, null);
    assert.deepEqual(results.slice(announced), [1]);
    // a Build import owns the pending job it schedules, even for a compiling revision
    const edited = MULTI_PASS_ROOT.replace('Body one.', 'Body one, leased.');
    c.schedule(edited, 2);
    await untilRunning(c);
    const lease = c.acquireBuildLease('build:same-rev', 60_000);
    assert.ok(lease.acquired);
    c.schedule(edited, 2);
    assert.equal(c.pendingJob?.rev, 2, 'the Build import finds its pending job');
    c.releaseBuildLease('build:same-rev', lease.token);
    await c.settle();
    assert.equal(c.info().rev, 2);
    assert.equal(c.info().error, null);
  } finally {
    c.dispose();
  }
});

test('open starts the canonical baseline beside the resident boot and compiles it once', opts, async () => {
  const work = WORK + '-open-baseline';
  rmSync(work, { recursive: true, force: true });
  const eng = new CheckpointEngine({ workDir: work });
  const arrivals = [];
  eng.onCanonical = (info) => arrivals.push({ id: info.id, rev: info.rev });
  try {
    const source = [
      '\\documentclass{article}',
      '\\begin{document}',
      'First paragraph of the opened document.',
      '',
      'Second paragraph.',
      '\\end{document}',
      '',
    ].join('\n');
    const opening = eng.open(source);
    // scheduled before the boot walk runs, for the revision open publishes
    assert.equal(eng.canonical.pendingJob?.rev, eng.srcRev + 1);
    const report = await opening;
    assert.equal(report.mode, 'structured');
    await eng.canonical.settle();
    const info = eng.canonical.info();
    assert.equal(info.error, null);
    assert.equal(info.rev, eng.srcRev);
    assert.equal(eng.canonical.generations.size, 1, 'the walk\'s own schedule() added no second compile');
    assert.ok(arrivals.some((arrival) => arrival.rev === eng.srcRev),
      'the arrival hooks (verification, crop, checkpoint budget) saw the current revision');
  } finally {
    await eng.close();
  }
});

test('a chapter window: an index nobody prints costs no pass, and a chapter come back to settles at once', opts, async () => {
  const work = `${WORK}-window`;
  rmSync(work, { recursive: true, force: true });
  const chapter = (name, more = '') => ['\\documentclass{article}', '\\usepackage{makeidx}', '\\makeindex', '\\begin{document}',
    `\\section{${name}}\\label{sec:${name}}See \\ref{sec:${name}}.\\index{${name}}${more}`, '\\end{document}', ''].join('\n');
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    await c.ensure(chapter('one'), 1);
    c.noteWindow('one.tex', 1);
    assert.equal((await c.ensure(chapter('one', ' Typed.'), 2)).passes, 1);
    c.noteWindow('two.tex', 3);
    const two = await c.ensure(chapter('two'), 3);
    assert.equal(two.passes, 2, 'its own labels, and no third pass for the index');
    assert.match(two.seedFiles.ind, /two/, 'the index is still made');
    c.noteWindow('one.tex', 4);
    const back = await c.ensure(chapter('one', ' Typed again.'), 4);
    assert.equal(back.passes, 1);
    assert.match(back.seedFiles.aux, /sec:one/);
    c.noteWindow('one.tex', 5); // (named again)
    assert.deepEqual(c.windows.at(-1), { chapter: 'one.tex', rev: 4, before: 0 });
    c.noteWindow('two.tex', 9);
    c.noteWindow('two.tex', 8, 12); // (the edit before it took no revision)
    assert.deepEqual(c.windows.at(-1), { chapter: 'two.tex', rev: 8, before: 12 });
  } finally {
    await c.dispose?.();
    rmSync(work, { recursive: true, force: true });
  }
});

test('a chapter come back to reads its own package files, not those of the chapter between', opts, async () => {
  const work = `${WORK}-carried`;
  rmSync(work, { recursive: true, force: true });
  // a contents file of its own, as titletoc's .ptc or listings' .lol: read, then written again
  const chapter = (name, more = '') => ['\\documentclass{article}', '\\newwrite\\partfile', '\\begin{document}',
    `\\section{${name}}\\label{sec:${name}}`, '\\InputIfFileExists{\\jobname.ptc}{}{\\gdef\\partis{none}}\\typeout{PART \\partis}',
    '\\immediate\\openout\\partfile=\\jobname.ptc', `\\immediate\\write\\partfile{\\gdef\\string\\partis{${name}}}`,
    '\\immediate\\closeout\\partfile', `Text${more}`, '\\end{document}', ''].join('\n');
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  const read = () => /PART (\w+)/.exec(readFileSync(path.join(work, 'canon.log'), 'utf8'))?.[1];
  try {
    c.noteWindow('one.tex', 1);
    await c.ensure(chapter('one'), 1);
    c.noteWindow('two.tex', 2);
    await c.ensure(chapter('two'), 2);
    assert.equal(read(), 'two');
    c.noteWindow('one.tex', 3);
    const back = await c.ensure(chapter('one', ' typed'), 3);
    assert.equal(back.passes, 1);
    assert.equal(read(), 'one');
  } finally {
    await c.dispose?.();
    rmSync(work, { recursive: true, force: true });
  }
});

test('canonical runs makeindex between passes, as the Build does (tex64-internal #68)', opts, async () => {
  const work = `${WORK}-index`;
  rmSync(work, { recursive: true, force: true });
  const doc = (word) => [
    '\\documentclass{article}',
    '\\usepackage{makeidx}',
    '\\makeindex',
    '\\begin{document}',
    `${word}\\index{alpha}`,
    '\\clearpage',
    'Beta\\index{beta}',
    '\\printindex',
    '\\end{document}',
    '',
  ].join('\n');
  const c = new CanonicalRenderer({ workDir: work, debounceMs: 0 });
  try {
    const first = await c.ensure(doc('Alpha'), 1);
    assert.equal(first.pageCount, 3, 'the index page is part of the output');
    assert.match(first.seedFiles.ind, /\\item alpha, 1/);
    // A body edit that leaves every \index entry alone reuses the index:
    // one pass, no makeindex.
    const second = await c.ensure(doc('Alpha edited'), 2);
    assert.equal(second.pageCount, 3);
    assert.equal(second.passes, 1);
  } finally {
    await c.dispose?.();
    rmSync(work, { recursive: true, force: true });
  }
});
