// ShippingChain — where a replay ends.
// A replay that reaches a page boundary past its edit in the state the
// displayed run stood in there is shown from that boundary at once; it
// reads on to the end of the document behind the viewer, and whatever it
// ships otherwise there is shown then.
// These fork real lualatex processes; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ShippingChain } from '../engine/checkpoint/shipping.js';

const execFileP = promisify(execFile);
const WORK = process.env.TDOM_TEST_WORK_ROOT
  ? path.join(process.env.TDOM_TEST_WORK_ROOT, '.tdom-ship-rejoin-test')
  : fileURLToPath(new URL('../.tdom-ship-rejoin-test', import.meta.url));

const available = await execFileP('lualatex', ['--version'], { timeout: 15_000 }).then(() => true, () => false);
const opts = available ? {} : { skip: 'lualatex not installed' };

const ENTRIES = 150;
const FILL = 'The quick brown fox jumps over the lazy dog.';
const body = (first = '') => [
  '\\documentclass{article}',
  '\\begin{document}',
  first,
  ...Array.from({ length: ENTRIES }, (_, i) => `\\section{Topic ${i + 1}}\n\nParagraph${i + 1}Start ${FILL}\n`),
  '\\end{document}',
  '',
].join('\n');
// A short paragraph per section: page boundaries all along the body.
const sectioned = body();
// The same with a word every paragraph from the middle on takes from a
// definition near the top.
const defined = body('\\def\\tdomword{A}%\n').replace(/Paragraph(\d+)Start/g, (whole, n) => (
  Number(n) > 75 ? `${whole} \\tdomword{}` : whole));
const typeAt = (text, paragraph, insert = 'z') => {
  const needle = `Paragraph${paragraph}Start`;
  const at = text.indexOf(needle) + needle.length;
  return text.slice(0, at) + insert + text.slice(at);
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
  return { labelSeed, contents: {}, seedFiles: { aux } };
}

async function until(condition, what, timeoutMs = 120_000) {
  const t0 = Date.now();
  while (!condition()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const settled = (chain) => until(() => chain.err || (chain.done && chain.info().waveReady === true), 'wave')
  .then(() => { if (chain.err) throw chain.err; });
const pageText = async (pdf, page) => (
  await execFileP('pdftotext', ['-f', String(page), '-l', String(page), '-layout', pdf, '-'], { timeout: 30_000 })
).stdout;

const previousCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
const chains = [];
async function boot(name, src) {
  const workDir = path.join(WORK, name);
  const seeds = await coldSeeds(src, path.join(WORK, `${name}-truth`));
  mkdirSync(workDir, { recursive: true });
  const chain = new ShippingChain({ workDir, docDir: WORK, checkpointBudget: () => 3 });
  chain.waves = [];
  chain.settles = [];
  chain.onWave = (wave) => chain.waves.push(wave);
  chain.onSettled = (event) => chain.settles.push(event);
  chains.push(chain);
  await chain.open(src, seeds);
  await settled(chain);
  assert.equal(chain.info().baselineReady, true);
  return chain;
}

before(() => {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  // (what is shown and when is the subject here, not the deadline)
  process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
});

after(async () => {
  for (const chain of chains) await chain.close().catch(() => {});
  if (previousCutoff === undefined) delete process.env.TDOM_SHIP_WAVE_CUTOFF;
  else process.env.TDOM_SHIP_WAVE_CUTOFF = previousCutoff;
  rmSync(WORK, { recursive: true, force: true });
});

test('a key in a paragraph is shown from the page where its replay met the displayed run', opts, async () => {
  const chain = await boot('met', sectioned);
  const pages = chain.baselinePages;
  const before75 = chain.ships.find((ship) => ship.nline >= 150)?.page;
  assert.ok(before75 > 2 && before75 < pages - 2, `the paragraph is in the middle (page ${before75} of ${pages})`);
  const baselinePdf = chain.publishedPdf;

  const typed = typeAt(sectioned, 75);
  assert.equal(chain.resume(typed).mode, 'resumed');
  await until(() => chain.err || chain.waves.length === 1, 'the wave');
  const wave = chain.waves[0];
  assert.ok(Number.isInteger(wave.metAt), 'the wave was shown before its replay reached the end');
  assert.ok(wave.metAt < pages, `it met the displayed run at page ${wave.metAt} of ${pages}`);
  assert.deepEqual(wave.pages, Array.from({ length: pages }, (_, index) => index + 1), 'every page stays on display');
  assert.equal(wave.changedPages.at(-1), wave.metAt);
  // the pages up to that boundary are the replay's, the rest as they stood
  const early = chain.pdfOfPage(wave.metAt);
  assert.notEqual(early, baselinePdf);
  assert.equal(chain.pdfOfPage(wave.metAt + 1), baselinePdf);
  const shown = await pageText(early, wave.metAt);
  assert.match(shown, /Paragraph75Startz/);
  assert.ok((await chain.pageSVG(wave.metAt)).includes('<svg'));

  await settled(chain);
  // the replay read on to the end: nothing it shipped there differs, its
  // complete PDF is the one behind every page now
  assert.equal(chain.waves.length, 1, 'no page is drawn a second time');
  assert.deepEqual(chain.settles.map((event) => event.repainted), [false]);
  assert.notEqual(chain.publishedPdf, baselinePdf);
  assert.equal(chain.pdfOfPage(1), chain.publishedPdf);
  assert.equal(chain.pdfOfPage(pages), chain.publishedPdf);
  assert.equal(await pageText(chain.publishedPdf, wave.metAt), shown);
  assert.equal(chain.ships.length, pages);

  // the next key there replays from the boundary before it and meets again
  const again = typeAt(typed, 75);
  const resumed = chain.resume(again);
  assert.equal(resumed.mode, 'resumed');
  assert.ok(resumed.fromPage > 1, 'a process waits before the paragraph');
  await until(() => chain.err || chain.waves.length === 2, 'the second wave');
  assert.equal(chain.waves[1].metAt, wave.metAt);
  await settled(chain);
  assert.match(await pageText(chain.publishedPdf, wave.metAt), /Paragraph75Startzz/);

  // a session leaves the directories of the runs it still stands on, not
  // one per key, and one file per unit of the source
  const names = readdirSync(chain.workDir);
  assert.ok(names.filter((name) => name.startsWith('ship-g')).length <= 6, names.join(' '));
  assert.equal(readdirSync(path.join(chain.workDir, 'feed')).length, chain.lines.length);
});

test('pages a replay ships otherwise after it met the displayed run are drawn when it ends', opts, async () => {
  const chain = await boot('otherwise', defined);
  const pages = chain.baselinePages;
  // one character for another inside the definition: as many tokens as
  // before, so every boundary stands in the state it stood in — and every
  // paragraph that takes the word prints another
  const typed = defined.replace('\\def\\tdomword{A}', '\\def\\tdomword{B}');
  assert.equal(chain.resume(typed).mode, 'resumed');
  await until(() => chain.err || chain.waves.length >= 1, 'the wave');
  const wave = chain.waves[0];
  assert.ok(Number.isInteger(wave.metAt) && wave.metAt < pages, 'the replay met the displayed run on its way');
  await settled(chain);
  assert.deepEqual(chain.settles.map((event) => event.repainted), [true]);
  assert.equal(chain.waves.length, 2, 'the pages that differ are announced');
  const [, later] = chain.waves;
  assert.equal(later.gen, wave.gen);
  assert.equal(later.pass, 1);
  assert.ok(later.changedPages.length > 0 && later.changedPages.every((page) => page > wave.metAt));
  const last = later.changedPages.at(-1);
  assert.match(await pageText(chain.pdfOfPage(last), last), /Start B\b/);
  assert.equal(chain.pdfOfPage(last), chain.publishedPdf);
});

test('text a macro keeps after its page: the boundary counts once the edit has shown and the next page came out as displayed', opts, async () => {
  // the paragraph is printed from a macro that keeps its text (as a table
  // package keeps its cells, or a class the last heading)
  const kept = sectioned.replace('Paragraph75Start', '\\gdef\\tdomkept{Paragraph75Start}\\tdomkept{}');
  const chain = await boot('kept', kept);
  const pages = chain.baselinePages;
  const baselinePdf = chain.publishedPdf;
  const displayedBefore = new Map(chain.displayed);
  const typed = typeAt(kept, 75);
  assert.match(typed, /\\gdef\\tdomkept\{Paragraph75Startz\}/);
  assert.equal(chain.resume(typed).mode, 'resumed');
  await until(() => chain.err || chain.waves.length === 1, 'the wave');
  const wave = chain.waves[0];
  assert.ok(Number.isInteger(wave.metAt) && wave.metAt < pages, `met at ${wave.metAt} of ${pages}`);
  // one token more is held from the paragraph on: its own page does not
  // count, the first page after it that came out as displayed does
  let shownOn = 0;
  for (let page = wave.fromPage; page <= wave.metAt && !shownOn; page++) {
    if (/Paragraph75Startz/.test(await pageText(chain.pdfOfPage(page), page))) shownOn = page;
  }
  assert.ok(shownOn > 0 && shownOn < wave.metAt, `the edit shows on page ${shownOn}, the replay met at ${wave.metAt}`);
  const met = chain.ships.find((ship) => ship.gen === wave.gen && ship.page === wave.metAt);
  const there = displayedBefore.get(wave.metAt);
  assert.equal(met.state, there.state);
  assert.equal(met.content, there.content);
  assert.notEqual(met.held, there.held, 'the replay holds another number of tokens there than the displayed run did');
  assert.equal(chain.pdfOfPage(wave.metAt + 1), baselinePdf);
  await settled(chain);
  assert.equal(chain.waves.length, 1, 'no page is drawn a second time');
  assert.deepEqual(chain.settles.map((event) => event.repainted), [false]);
});

test('an edit that shows on no page before its effect is read on to the end', opts, async () => {
  const chain = await boot('unseen', defined);
  const pages = chain.baselinePages;
  // a character more in the definition: nothing on its own page, and every
  // paragraph that takes the word prints another
  const typed = defined.replace('\\def\\tdomword{A}', '\\def\\tdomword{AB}');
  assert.equal(chain.resume(typed).mode, 'resumed');
  await until(() => chain.err || chain.waves.length >= 1 || chain.info().rejectReason, 'the wave');
  if (chain.err) throw chain.err;
  assert.equal(chain.info().rejectReason, null);
  const wave = chain.waves[0];
  assert.ok(!Number.isInteger(wave.metAt), `shown when the replay ended, not from page ${wave.metAt}`);
  await settled(chain);
  assert.equal(chain.waves.length, 1);
  assert.match(await pageText(chain.publishedPdf, pages), /Start AB\b/);
  assert.equal(chain.pdfOfPage(pages), chain.publishedPdf);
});

test('a key that moves every page after it is shown when its replay ends, as before', opts, async () => {
  const chain = await boot('moved', sectioned);
  const pages = chain.baselinePages;
  // enough text to push a line onto the next page, and so on to the end
  const typed = typeAt(sectioned, 20, ` ${FILL} ${FILL} ${FILL} ${FILL} ${FILL}`);
  const resumed = chain.resume(typed);
  assert.equal(resumed.mode, 'resumed');
  await until(() => chain.err || chain.done, 'the replay');
  await until(() => chain.err || chain.waves.length === 1 || chain.info().rejectReason, 'its outcome');
  if (chain.err) throw chain.err;
  if (chain.waves.length) {
    // same number of pages: whatever was shown, nothing stays from before
    // the edit where the replay shipped otherwise
    await settled(chain);
    assert.equal(chain.ships.length, pages);
    assert.equal(chain.pdfOfPage(pages), chain.publishedPdf);
  } else {
    assert.equal(chain.info().rejectReason, 'page-count-changed');
  }
});

test('the replay behind a held key reads on once typing has paused', opts, async () => {
  const chain = await boot('paused', sectioned);
  const reading = [];
  let held = false;
  const record = chain.onWave;
  chain.onWave = (wave) => {
    record(wave);
    // (another key the viewer paints itself, typed while the wave is on display)
    if (held) chain.noteKey();
    setImmediate(() => reading.push(chain.rootPeer?.readingOn === true));
  };
  const first = typeAt(sectioned, 75);
  assert.equal(chain.resume(first).mode, 'resumed');
  await until(() => chain.err || chain.waves.length === 1, 'the wave');
  assert.ok(Number.isInteger(chain.waves[0].metAt));
  await settled(chain);
  // what the next key here is expected to take is what this one took
  assert.ok(chain.shownEstimateMs() >= 0 && chain.shownEstimateMs() < 60_000);

  held = true;
  chain.noteKey();
  assert.equal(chain.resume(typeAt(first, 75)).mode, 'resumed');
  await until(() => chain.err || chain.waves.length === 2, 'the second wave');
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  // a key that reaches the chain at once is read on from at once; behind a
  // held one the replay waits where it met the displayed run
  assert.deepEqual(reading, [true, false]);
  assert.equal(chain.info().waveShown, true);
  assert.equal(chain.info().waveReady, false);
  await settled(chain);
  assert.deepEqual(chain.settles.map((event) => event.repainted), [false, false]);
});

test('a held key waits as long as its replay is expected to take', async () => {
  const { shipHoldMs, shipCatchupMs } = await import('../engine/checkpoint/ship-pacing.js');
  const engine = (shown) => ({ shipping: { shownEstimateMs: () => shown } });
  assert.equal(shipHoldMs(engine(null)), shipCatchupMs());
  assert.equal(shipHoldMs(engine(120)), 120);
  assert.equal(shipHoldMs(engine(60_000)), shipCatchupMs());
  assert.equal(shipHoldMs({}), shipCatchupMs());
});

test('a replay the next key overtakes still shows its pages, beside the replay of that key', opts, async () => {
  const chain = await boot('overtaken', sectioned);
  const pages = chain.baselinePages;
  const order = [];
  chain.onWave = (wave) => { chain.waves.push(wave); order.push(wave.gen); };
  chain.onOvertakenWave = (wave) => {
    order.push(wave.gen);
    // (its PDF is the chain's for as long as its pages are the ones shown: read from a copy)
    const pdf = chain.pdfOfWavePage(wave.gen, wave.metAt);
    const copy = path.join(WORK, `overtaken-g${wave.gen}.pdf`);
    copyFileSync(pdf, copy);
    chain.overtakenWaves.push({ ...wave, pdf, copy, beyond: chain.pdfOfWavePage(wave.gen, wave.metAt + 1) });
  };
  chain.overtakenWaves = [];
  // (a key first: the ones that follow start from the process it leaves before the paragraph)
  const first = typeAt(sectioned, 75);
  chain.resume(first);
  await settled(chain);
  const displayedPdf = chain.publishedPdf;

  // the next key comes while the replay of this one has shipped a page and shown nothing
  const second = typeAt(first, 75, 'q');
  const third = typeAt(second, 75, 'w');
  let overtakenGen = null;
  chain.onShip = ({ gen }) => {
    if (overtakenGen !== null || gen !== chain.gen) return;
    overtakenGen = gen;
    assert.equal(chain.resume(third).mode, 'resumed');
  };
  assert.equal(chain.resume(second).mode, 'resumed');
  await until(() => chain.err || overtakenGen !== null, 'the first page of the replay');
  assert.equal(chain.info().overtaken, overtakenGen);
  assert.equal(chain.gen, overtakenGen + 1);
  await until(() => chain.err || (chain.overtakenWaves.length === 1 && chain.waves.length === 2), 'both waves');
  assert.deepEqual(order.slice(-2), [overtakenGen, overtakenGen + 1], 'the overtaken replay shows first');

  // its pages are the ones from its first to where it met the displayed
  // run, of the text it read; nothing of what the chain displays moved
  const behind = chain.overtakenWaves[0];
  assert.equal(behind.gen, overtakenGen);
  assert.ok(behind.metAt < pages);
  assert.deepEqual(behind.pages, Array.from({ length: behind.metAt - behind.fromPage + 1 }, (_, i) => behind.fromPage + i));
  assert.notEqual(behind.pdf, displayedPdf);
  assert.match(await pageText(behind.copy, behind.metAt), /Paragraph75Startqz/);
  assert.equal(behind.beyond, null, 'only the pages it showed');

  // the replay of the last key shows every page, the overtaken one's included
  const wave = chain.waves[1];
  assert.equal(wave.gen, overtakenGen + 1);
  assert.deepEqual(wave.pages, Array.from({ length: pages }, (_, index) => index + 1));
  assert.match(await pageText(chain.pdfOfPage(wave.metAt), wave.metAt), /Paragraph75Startwqz/);
  assert.equal(chain.info().overtaken, null);
  assert.equal(chain.info().overtakenShown, null);
  assert.equal(chain.pdfOfWavePage(overtakenGen, behind.metAt), null);
  await settled(chain);
  assert.equal(chain.waves.length, 2);
  assert.deepEqual([...chain.peers].filter((peer) => peer.alive && peer.gen === overtakenGen && peer.role !== 'ckpt'), [],
    'no process of the overtaken replay is left');

  // keys faster than that: one replay reads on, the one of the last key is
  // shown, and the ones between are given up as before
  chain.onShip = null;
  const texts = ['a', 'b', 'c'].reduce((all, letter) => [...all, typeAt(all.at(-1), 75, letter)], [third]).slice(1);
  const base = chain.gen;
  for (const text of texts) assert.equal(chain.resume(text).mode, 'resumed');
  assert.equal(chain.info().overtaken, base + 1);
  await until(() => chain.err || chain.waves.length === 3, 'the wave of the last key');
  assert.equal(chain.waves[2].gen, base + 3);
  await settled(chain);
  assert.match(await pageText(chain.publishedPdf, chain.waves[2].metAt), /Paragraph75Startcbawqz/);
  assert.ok(chain.overtakenWaves.every((shown) => shown.gen !== base + 2), 'the replay between them showed nothing');
  // (shown when it met the displayed run before the last key's replay did)
  for (const shown of chain.overtakenWaves.slice(1)) {
    assert.equal(shown.gen, base + 1);
    assert.match(await pageText(shown.copy, shown.metAt), /Paragraph75Startawqz/);
  }
});

// One line a paragraph and nothing that stretches between them: a paragraph
// that takes a second line moves every page break after it, down to the end
// of the document. No replay of the text after that meets the run displayed
// before it.
const flat = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\parindent=0pt \\parskip=0pt',
  '',
  ...Array.from({ length: 2400 }, (_, i) => `Paragraph${i + 1}Start ${FILL}\n`),
  '\\end{document}',
  '',
].join('\n');
const WRAP = ` ${'w'.repeat(30)}`; // a word the paragraph's line has no room for
const sameAsFresh = async (chain, text, name, pages) => {
  const truth = path.join(WORK, name);
  await coldSeeds(text, truth);
  for (const page of pages) {
    assert.equal(await pageText(chain.publishedPdf, page), await pageText(path.join(truth, 'main.pdf'), page),
      `page ${page} is the one a fresh LuaLaTeX process sets`);
  }
};

test('an overtaken replay that meets the displayed run nowhere leaves its run for the next replay to meet', opts, async () => {
  const chain = await boot('shifted', flat);
  const pages = chain.baselinePages;
  chain.onWave = (wave) => chain.waves.push({ ...wave, lastPagePdf: chain.pdfOfPage(pages) });
  chain.overtakenWaves = [];
  chain.onOvertakenWave = (wave) => {
    chain.overtakenWaves.push({ ...wave, pdf: chain.pdfOfWavePage(wave.gen, pages) });
    chain.afterOvertaken?.();
  };
  // (a key first: the ones that follow start from the process it leaves before the paragraph)
  const first = typeAt(flat, 300);
  chain.resume(first);
  await settled(chain);
  assert.ok(chain.waves.at(-1).metAt < pages - 10, 'a key that moves no line meets the displayed run at once');

  // The paragraph takes a second line. The next key comes when the replay
  // of that has all but read to the end of the document...
  const wrapped = typeAt(first, 300, WRAP);
  const second = typeAt(wrapped, 300, 'q');
  const third = typeAt(second, 300, 'x');
  let wrappedGen = null;
  chain.onShip = ({ gen, page }) => {
    if (wrappedGen !== null || gen !== chain.gen || page < pages - 1) return;
    wrappedGen = gen;
    assert.equal(chain.resume(second).mode, 'resumed');
    assert.equal(chain.info().overtaken, wrappedGen);
  };
  // ...and the one after it when the overtaken replay has shown its pages.
  let thirdGen = null;
  chain.afterOvertaken = () => {
    chain.afterOvertaken = null;
    assert.equal(chain.info().leftRun, wrappedGen);
    assert.equal(chain.resume(third).mode, 'resumed');
    thirdGen = chain.gen;
    assert.equal(chain.info().leftRun, null, 'the replay of this key is told to meet it');
  };
  const shown = chain.waves.length;
  assert.equal(chain.resume(wrapped).mode, 'resumed');
  await until(() => chain.err || chain.waves.length > shown, 'the wave of the third key');

  // every page from its first to the last, of the text it read
  const behind = chain.overtakenWaves[0];
  assert.equal(behind.gen, wrappedGen);
  assert.equal(behind.metAt, undefined, 'it met the displayed run nowhere');
  assert.deepEqual(behind.pages, Array.from({ length: pages - behind.fromPage + 1 }, (_, i) => behind.fromPage + i));
  // the replay of the third key met that run a page on, and the pages
  // after the boundary are that run's until the replay has read on
  const wave = chain.waves.at(-1);
  assert.equal(wave.gen, thirdGen);
  assert.ok(wave.metAt < pages - 10, `met at page ${wave.metAt} of ${pages}`);
  assert.equal(wave.lastPagePdf, behind.pdf);
  await settled(chain);
  assert.equal(chain.settles.at(-1).repainted, false, 'it went on to ship the pages that run had');
  assert.match(await pageText(chain.publishedPdf, wave.fromPage), /Paragraph300Startxq w{30}/);
  await sameAsFresh(chain, third, 'shifted-third', [wave.fromPage, wave.metAt, wave.metAt + 1, pages - 1, pages]);
  assert.deepEqual([...chain.peers].filter((peer) => peer.alive && peer.role !== 'ckpt' && peer.gen < thirdGen), [],
    'no process of the replays before it is left');
});

test('a replay the compile was let go beside is shown at the end of the document, overtaken by the next key or not', opts, async () => {
  const chain = await boot('late', flat);
  const pages = chain.baselinePages;
  const first = typeAt(flat, 300);
  chain.resume(first);
  await settled(chain);
  try {
    // it meets the run on display nowhere, and is at the end of the document before the next key
    const wrapped = typeAt(first, 300, WRAP);
    process.env.TDOM_SHIP_WAVE_CUTOFF = '1';
    let shown = chain.waves.length;
    assert.equal(chain.resume(wrapped).mode, 'resumed');
    const overdueGen = chain.gen;
    await until(() => chain.err || chain.waves.length > shown, 'the wave of the replay that read to the end');
    process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
    assert.equal(chain.waves.at(-1).gen, overdueGen);
    assert.equal(chain.waves.at(-1).metAt, undefined);
    assert.equal(chain.info().overdue, true, 'the compile was let go beside it');
    assert.equal(chain.info().rejectReason, null);
    await settled(chain);
    await sameAsFresh(chain, wrapped, 'overdue-wrapped', [chain.waves.at(-1).fromPage, pages - 1, pages]);
    shown = chain.waves.length;
    const second = typeAt(wrapped, 300, 'q');
    assert.equal(chain.resume(second).mode, 'resumed');
    await until(() => chain.err || chain.waves.length > shown, 'the wave of the next key');
    assert.ok(chain.waves.at(-1).metAt < pages - 10, `met at page ${chain.waves.at(-1).metAt} of ${pages}`);
    await settled(chain);
    assert.equal(chain.settles.at(-1).repainted, false);
    await sameAsFresh(chain, second, 'late-second', [chain.waves.at(-1).metAt, pages - 1, pages]);

    // the next key comes while such a replay still reads on: it is not stopped
    const again = typeAt(second, 600, WRAP);
    const third = typeAt(again, 600, 'q');
    const fourth = typeAt(third, 600, 'x');
    let againGen = null;
    chain.onShip = ({ gen, page }) => {
      if (againGen !== null || gen !== chain.gen || page < pages - 1) return;
      againGen = gen;
      process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
      assert.equal(chain.info().overdue, true);
      assert.equal(chain.resume(third).mode, 'resumed');
      assert.equal(chain.info().overtaken, againGen, 'it reads on behind the replay of that key');
    };
    process.env.TDOM_SHIP_WAVE_CUTOFF = '1';
    assert.equal(chain.resume(again).mode, 'resumed');
    await until(() => chain.err || (againGen !== null && chain.info().leftRun === againGen), 'the run it leaves');
    assert.equal(chain.info().overtakenShown?.gen, againGen, 'its pages are shown beside what is displayed');
    shown = chain.waves.length;
    assert.equal(chain.resume(fourth).mode, 'resumed');
    const fourthGen = chain.gen;
    await until(() => chain.err || chain.waves.length > shown, 'the wave of the key after that');
    assert.equal(chain.waves.at(-1).gen, fourthGen);
    assert.ok(chain.waves.at(-1).metAt < pages - 10, `met at page ${chain.waves.at(-1).metAt} of ${pages}`);
    await settled(chain);
    await sameAsFresh(chain, fourth, 'late-fourth', [chain.waves.at(-1).metAt, pages - 1, pages]);
  } finally {
    process.env.TDOM_SHIP_WAVE_CUTOFF = '60000';
  }
});

// (pgf writes the opacities its pictures use at the end of the document; the
// PDF of a replay that ends early is shown too)
test('the pages of a replay that ends early keep the opacity of their pictures', opts, async () => {
  const src = sectioned
    .replace('\\begin{document}', '\\usepackage{tikz}\n\\begin{document}')
    .replace('Paragraph76Start', () => '\\tikz\\fill[red, opacity=0.3] (0,0) rectangle (1,.2); Paragraph76Start');
  const chain = await boot('opacity', src);
  assert.equal(chain.resume(typeAt(src, 76)).mode, 'resumed');
  await until(() => chain.err || chain.waves.length === 1, 'the wave');
  const wave = chain.waves[0];
  assert.ok(Number.isInteger(wave.metAt), 'the wave was shown before its replay reached the end');
  const svgs = await Promise.all(wave.changedPages.map((page) => chain.pageSVG(page)));
  assert.ok(svgs.some((svg) => svg.includes('fill-opacity="0.3"')), 'the picture is as pale as in the exact paper');
  await settled(chain);
});
