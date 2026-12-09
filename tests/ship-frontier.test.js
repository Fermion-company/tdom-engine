// ShippingChain — where a replay starts.
// A page-boundary checkpoint must own its place in every file TeX is
// reading when the page ships, and the boundary just before an edit must be
// there for the next keystroke, whether or not this one's wave was shown.
// These fork real lualatex processes; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ShippingChain } from '../engine/checkpoint/shipping.js';

const execFileP = promisify(execFile);
const WORK = process.env.TDOM_TEST_WORK_ROOT
  ? path.join(process.env.TDOM_TEST_WORK_ROOT, '.tdom-ship-frontier-test')
  : fileURLToPath(new URL('../.tdom-ship-frontier-test', import.meta.url));

const available = await execFileP('lualatex', ['--version'], { timeout: 15_000 }).then(() => true, () => false);
const opts = available ? {} : { skip: 'lualatex not installed' };

const ENTRIES = 150;
const FILL = 'The quick brown fox jumps over the lazy dog.';
// Five pages of contents and one of text: every page boundary but the last
// falls inside \tableofcontents, with most of the .toc still unread.
const contentsHeavy = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\tableofcontents',
  '',
  `Paragraph1Start ${FILL}`,
  '',
  Array.from({ length: ENTRIES }, (_, i) =>
    `\\addcontentsline{toc}{section}{Topic ${i + 1} on the measurement of long documents}%`).join('\n'),
  `Closing paragraph. ${FILL}`,
  '',
  '\\end{document}',
  '',
].join('\n');
// A short paragraph per section: page boundaries all along the body.
const sectioned = [
  '\\documentclass{article}',
  '\\begin{document}',
  ...Array.from({ length: ENTRIES }, (_, i) => `\\section{Topic ${i + 1}}\n\nParagraph${i + 1}Start ${FILL}\n`),
  '\\end{document}',
  '',
].join('\n');
const typeAt = (text, paragraph) => {
  const needle = `Paragraph${paragraph}Start`;
  const at = text.indexOf(needle) + needle.length;
  return text.slice(0, at) + 'z' + text.slice(at);
};

async function coldSeeds(src, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), src);
  for (let pass = 0; pass < 2; pass++) {
    await execFileP('lualatex', ['-interaction=nonstopmode', 'main.tex'], { cwd: dir, timeout: 120_000 });
  }
  const aux = readFileSync(path.join(dir, 'main.aux'), 'utf8');
  const labelSeed = [...aux.matchAll(/\\newlabel\{([^}]+)\}\{\{([^{}]*)\}/g)].map((m) => [m[1], m[2]]);
  const contents = {};
  for (const ext of ['toc', 'lof', 'lot']) {
    const file = path.join(dir, 'main.' + ext);
    if (existsSync(file)) contents[ext] = readFileSync(file, 'utf8');
  }
  return { labelSeed, contents };
}

async function until(condition, what, timeoutMs = 120_000) {
  const t0 = Date.now();
  while (!condition()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const settled = (chain) => until(() => chain.err || (chain.done && chain.info().waveReady === true), 'wave')
  .then(() => { if (chain.err) throw chain.err; });

const previousCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
const chains = [];
async function boot(name, src, options = {}) {
  const workDir = path.join(WORK, name);
  const seeds = await coldSeeds(src, path.join(WORK, `${name}-truth`));
  mkdirSync(workDir, { recursive: true });
  const chain = new ShippingChain({ workDir, docDir: WORK, ...options });
  chains.push(chain);
  await chain.open(src, seeds);
  await settled(chain);
  assert.equal(chain.info().baselineReady, true);
  return chain;
}

before(() => {
  if (!available) return;
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
});
after(async () => {
  for (const chain of chains) await chain.close();
  if (previousCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
  else process.env.TDOM_SHIP_WAVE_CUTOFF = previousCutoff;
  rmSync(WORK, { recursive: true, force: true });
});

test('a checkpoint taken inside \\tableofcontents resumes with the rest of the contents', opts, async () => {
  process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
  const chain = await boot('contents', contentsHeavy);
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  // leave the second page's boundary as the nearest one before the text:
  // the .toc is not half read there yet
  assert.ok(chain.checkpoints.get(2)?.alive, 'the boot left a process at the second page');
  for (const [page, peer] of [...chain.checkpoints]) {
    if (page <= 2) continue;
    peer.send('DIE\n');
    chain.checkpoints.delete(page);
  }
  const resumed = chain.resume(typeAt(contentsHeavy, 1));
  assert.equal(resumed.mode, 'resumed');
  assert.equal(resumed.fromPage, 3);
  await settled(chain);
  assert.equal(chain.info().rejectReason, null, 'the replay reproduced the page sequence and every aux output');
  assert.equal(waves.length, 1);
  assert.equal(waves[0].fromPage, 3);
});

test('a replay the compile was let go beside is shown, and leaves the boundary before the edit for the next keystroke', opts, async () => {
  // root and one more process: nothing near the edit survives the boot
  const chain = await boot('late', sectioned, { checkpointBudget: () => 2 });
  const waves = [];
  const outcomes = [];
  chain.onWave = (wave) => waves.push(wave);
  chain.onWaveOutcome = (event) => outcomes.push(event.outcome);
  const middle = Math.floor(ENTRIES / 2);
  const typed = typeAt(sectioned, middle);

  process.env.TDOM_SHIP_WAVE_CUTOFF = '1';
  const first = chain.resume(typed);
  assert.equal(first.mode, 'resumed');
  const frontier = chain.info().frontier;
  assert.ok(frontier && frontier.page >= first.fromPage, 'the replay is told the last boundary before the edit');
  await settled(chain);
  assert.deepEqual(outcomes, ['overdue'], 'the compile was let go beside the replay');
  assert.equal(chain.info().rejectReason, null);
  assert.equal(waves.length, 1, 'its wave is shown when it is complete');
  assert.equal(chain.info().pages, chain.baselinePages);
  assert.equal(chain.info().frontier.state, 'ready');
  assert.ok(chain.info().checkpointPages.includes(frontier.page));

  process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
  const second = chain.resume(typeAt(typed, middle));
  assert.equal(second.mode, 'resumed');
  assert.equal(second.fromPage, frontier.page + 1, 'the next keystroke there resumes one page before the edit');
  await settled(chain);
  assert.equal(chain.info().rejectReason, null);
  assert.equal(waves.length, 2);
  assert.equal(waves[1].fromPage, frontier.page + 1);

  // a keystroke further down plants its own, past this one
  const further = chain.resume(typeAt(typeAt(typed, middle), ENTRIES - 2));
  assert.equal(further.mode, 'resumed');
  assert.ok(chain.info().frontier.page > frontier.page);
  await settled(chain);
  assert.equal(chain.info().rejectReason, null);
});

// Before any key there is no edit to stand next to. With room for two
// processes besides the root, the run that certifies the document leaves the
// coarsest boundary of a binary grid and the last one: an edit near the end
// replays from the later half, an edit on the last page from one page
// before it. (Keeping whichever boundary reported first left page 2: the
// first key near the end of a 52-page document then replayed all of it,
// 1250 ms to the exact page where 600 ms had been.)
test('the run that certifies a document leaves a resume point in its later half', opts, async () => {
  const chain = await boot('grid', sectioned, { checkpointBudget: () => 3 });
  const pages = chain.baselinePages;
  assert.ok(pages > 9, `the document has ${pages} pages`);
  // (the last boundary is kept as the newest; the grid is over the ones before it)
  const coarsest = 2 ** Math.floor(Math.log2(pages - 2));
  assert.ok(coarsest > (pages - 2) / 2);
  assert.deepEqual(chain.info().checkpointPages, [0, coarsest, pages - 1]);
});

// Where the first key lands is not known when the document is certified,
// but between keystrokes the caret is (warmEditOffset), or at least the page
// in sight (warmPage). A replay of the unchanged source leaves a process
// just before that place; the first key typed there replays from it, not
// from the root. (52 pages, production server and Live iframe: 1404 ms to
// the exact page for the first key in the middle of the document before
// this.)
test('a process is left before the reader\'s page, and the first key there replays from it', opts, async () => {
  const chain = await boot('reader', sectioned, { checkpointBudget: () => 3 });
  const pages = chain.baselinePages;
  const waves = [];
  chain.onWave = (wave) => waves.push(wave);
  const reader = 6;
  const generation = chain.info().gen;
  assert.ok(!chain.info().checkpointPages.some((page) => page >= reader - 3 && page < reader), 'nothing stands near the page yet');
  assert.equal(chain.plantBefore(reader), true);
  await until(() => chain.plant === null, 'the replay for the reader\'s page');
  const info = chain.info();
  assert.deepEqual(info.frontier, { page: reader - 2, state: 'ready' });
  assert.ok(info.checkpointPages.includes(reader - 2));
  // nothing of it is shown, and the certified run is as it was
  assert.deepEqual([info.gen, info.pages, info.rejectReason, waves.length], [generation, pages, null, 0]);
  assert.equal(chain.plantBefore(reader), false, 'one stands there already');

  process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
  try {
    // ten sections to a page: section 55 stands on page 6
    const typed = typeAt(sectioned, 55);
    const first = chain.resume(typed);
    assert.deepEqual([first.mode, first.fromPage], ['resumed', reader - 1]);
    await settled(chain);
    assert.equal(chain.info().rejectReason, null);
    assert.equal(waves.length, 1);
    // the caret the editor reports says more than a page does: the process
    // stands at the boundary a key there would be told to leave
    assert.equal(chain.plantBeforeOffset(typed.indexOf('Paragraph105Start')), true);
    await until(() => chain.plant === null, 'the replay for the caret');
    const caret = chain.info().frontier;
    assert.equal(caret.state, 'ready');
    // the page in sight alone asks for nothing more: one stands just above it
    assert.equal(chain.plantBefore(caret.page + 1), false);
    const again = typeAt(typed, 105);
    const second = chain.resume(again);
    assert.deepEqual([second.mode, second.fromPage], ['resumed', caret.page + 1]);
    await settled(chain);
    assert.deepEqual([chain.info().rejectReason, waves.length], [null, 2]);
    // a key preempts a replay for another place like any replay
    assert.equal(chain.plantBeforeOffset(again.indexOf('Paragraph75Start')), true);
    const third = chain.resume(typeAt(again, 140));
    assert.equal(third.mode, 'resumed');
    assert.equal(chain.plant, null);
    await settled(chain);
    assert.deepEqual([chain.info().rejectReason, waves.length], [null, 3]);
  } finally {
    if (previousCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
    else process.env.TDOM_SHIP_WAVE_CUTOFF = previousCutoff;
  }
});
