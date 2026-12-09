// ShippingChain — the pages around the reader, ahead of the wave.
// A replay whose pages end where the displayed run's did not reads on to
// the end of the document before its wave can be shown. The pages from its
// first to the one after the reader's are shown from a PDF of their own
// before that, where nothing they print can come from the text after them.
// These fork real lualatex processes; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ShippingChain } from '../engine/checkpoint/shipping.js';

const execFileP = promisify(execFile);
const WORK = process.env.TDOM_TEST_WORK_ROOT
  ? path.join(process.env.TDOM_TEST_WORK_ROOT, '.tdom-ship-cut-test')
  : fileURLToPath(new URL('../.tdom-ship-cut-test', import.meta.url));

const available = await execFileP('lualatex', ['--version'], { timeout: 15_000 }).then(() => true, () => false);
const opts = available ? {} : { skip: 'lualatex not installed' };

const PARAGRAPHS = 90;
const FILL = 'The quick brown fox jumps over the lazy dog.';
// Paragraphs of five to eight lines and nothing between them: a line more
// in one moves every page end after it.
const paragraph = (n) => `Paragraph${n}Start ${Array.from({ length: 5 + (n % 4) }, () => FILL).join(' ')}\n`;
const document = (each = paragraph, first = [], count = PARAGRAPHS) => [
  '\\documentclass{article}',
  '\\begin{document}',
  ...first,
  ...Array.from({ length: count }, (_, index) => each(index + 1)),
  '\\end{document}',
  '',
].join('\n');
const plain = document();
const headed = (n) => (n % 9 === 1 ? `\\section{Topic ${(n + 8) / 9}}\\label{sec:${(n + 8) / 9}}\n\n` : '') + paragraph(n);
const typeAt = (text, n, insert) => {
  const needle = `Paragraph${n}Start`;
  const at = text.indexOf(needle) + needle.length;
  return text.slice(0, at) + insert + text.slice(at);
};
const LINES = ` ${FILL} ${FILL}`; // (a line and a half more)
const PAGE_MORE = ` ${Array.from({ length: 70 }, () => FILL).join(' ')}`;

async function convergedCompile(src, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.tex'), src);
  let aux = null;
  for (let pass = 0; pass < 6; pass++) {
    await execFileP('lualatex', ['-interaction=nonstopmode', 'main.tex'], { cwd: dir, timeout: 300_000 }).catch(() => {});
    const now = readFileSync(path.join(dir, 'main.aux'), 'utf8');
    if (now === aux) break;
    aux = now;
  }
  const seedFiles = { aux };
  for (const ext of ['toc', 'lof', 'lot']) {
    try { seedFiles[ext] = readFileSync(path.join(dir, `main.${ext}`), 'utf8'); } catch { /* the document writes none */ }
  }
  return { pdf: path.join(dir, 'main.pdf'), seedFiles };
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
const ended = (chain) => until(() => chain.err || chain.lastRejectReason ||
  (chain.done && chain.info().waveReady === true), 'the end of the replay');
const pageText = async (pdf, page) => (
  await execFileP('pdftotext', ['-f', String(page), '-l', String(page), '-layout', pdf, '-'], { timeout: 30_000 })
).stdout;
/** The page of the displayed run that paragraph `n` starts on. */
async function pageOf(chain, n) {
  for (let page = 1; page <= chain.baselinePages; page++) {
    if ((await pageText(chain.pdfOfPage(page), page)).includes(`Paragraph${n}Start`)) return page;
  }
  throw new Error(`paragraph ${n} is on no page`);
}

const previousCutoff = process.env.TDOM_SHIP_WAVE_CUTOFF;
const chains = [];
async function boot(name, src) {
  const workDir = path.join(WORK, name);
  const truth = await convergedCompile(src, path.join(WORK, `${name}-truth`));
  mkdirSync(workDir, { recursive: true });
  const chain = new ShippingChain({
    workDir, docDir: WORK, checkpointBudget: () => 6, readerPage: () => chain.reader ?? null,
  });
  chain.waves = [];
  chain.cuts = [];
  chain.onWave = (wave) => chain.waves.push(wave);
  // (the PDF the pages are shown from, kept: the chain removes it when the wave has taken their place)
  chain.onCutWave = (wave) => {
    const pdf = chain.pdfOfWavePage(wave.gen, wave.cutAt);
    const kept = path.join(WORK, `${name}-cut-g${wave.gen}.pdf`);
    copyFileSync(pdf, kept);
    chain.cuts.push({ ...wave, pdf, kept, wavesBefore: chain.waves.length });
  };
  chains.push(chain);
  await chain.open(src, { seedFiles: truth.seedFiles });
  await settled(chain);
  assert.equal(chain.info().baselineReady, true);
  return chain;
}
/** The pages `cut` announced as changed are those of a compile of `src`. */
async function assertPagesOf(cut, src, name) {
  const truth = await convergedCompile(src, path.join(WORK, `${name}-typed`));
  for (const page of cut.changedPages) {
    assert.equal(await pageText(cut.kept, page), await pageText(truth.pdf, page), `page ${page} is the page of this text`);
  }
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

test('a replay that meets the displayed run nowhere shows the pages up to the one after the reader\'s first', opts, async () => {
  const chain = await boot('own-way', plain);
  const pages = chain.baselinePages;
  chain.reader = await pageOf(chain, 30);
  assert.ok(chain.reader > 2 && chain.reader < pages - 3, `the paragraph is in the middle (page ${chain.reader} of ${pages})`);

  // a key that leaves every line where it was: the replay meets the
  // displayed run at the next boundary, and no PDF of its own is asked for
  const keyed = typeAt(plain, 30, 'z');
  assert.equal(chain.resume(keyed).mode, 'resumed');
  await settled(chain);
  assert.ok(Number.isInteger(chain.waves[0].metAt), 'the replay met the displayed run');
  assert.equal(chain.info().cutWaves.made, 0);
  assert.equal(chain.cuts.length, 0);

  // a line more in the paragraph: every page end after it moves
  const typed = typeAt(keyed, 30, LINES);
  const resumed = chain.resume(typed);
  assert.equal(resumed.mode, 'resumed');
  await until(() => chain.err || chain.cuts.length === 1 || chain.lastRejectReason, 'the pages around the reader');
  const cut = chain.cuts[0];
  assert.ok(cut, `the pages were shown (${JSON.stringify(chain.info().cutWaves)})`);
  assert.ok(cut.cutAt > chain.reader && cut.cutAt < pages, `up to page ${cut.cutAt}, after the reader's ${chain.reader}`);
  assert.equal(cut.fromPage, resumed.fromPage);
  assert.deepEqual(cut.pages, Array.from({ length: cut.cutAt }, (_, index) => index + 1));
  assert.deepEqual(cut.changedPages, cut.pages.filter((page) => page >= cut.fromPage));
  assert.notEqual(cut.pdf, chain.publishedPdf, 'from a PDF of their own');
  await assertPagesOf(cut, typed, 'own-way');

  // the replay reads on: its wave takes the place of those pages
  await settled(chain);
  assert.equal(chain.waves.length, 2);
  assert.equal(chain.waves[1].metAt, undefined, 'the replay read to the end of the document');
  assert.deepEqual(chain.waves[1].pages, Array.from({ length: pages }, (_, index) => index + 1));
  assert.equal(chain.info().cutShown, null);
  assert.equal(chain.pdfOfWavePage(chain.gen, cut.cutAt), chain.publishedPdf);
  for (const page of cut.changedPages) {
    assert.equal(await pageText(chain.publishedPdf, page), await pageText(cut.kept, page), `page ${page} was the wave's page`);
  }
});

test('the pages around the reader are shown where the number of pages changes', opts, async () => {
  const chain = await boot('page-more', plain);
  const pages = chain.baselinePages;
  chain.reader = await pageOf(chain, 30);
  const typed = typeAt(plain, 30, PAGE_MORE);
  assert.equal(chain.resume(typed).mode, 'resumed');
  await ended(chain);
  // (the wave is refused: the compile brings the pages after these)
  assert.equal(chain.lastRejectReason, 'page-count-changed');
  assert.equal(chain.waves.length, 0);
  await until(() => chain.cuts.length === 1 || chain.info().cutWaves.refused, 'the pages around the reader');
  const cut = chain.cuts[0];
  assert.ok(cut, `the pages were shown (${JSON.stringify(chain.info().cutWaves)})`);
  assert.ok(cut.cutAt > chain.reader && cut.cutAt < pages);
  await assertPagesOf(cut, typed, 'page-more');
  assert.equal(chain.pdfOfWavePage(cut.gen, cut.cutAt), cut.pdf, 'the pages stay the ones shown until the compile has come');
});

test('pages that print a contents file are not among the pages shown ahead of the wave', opts, async () => {
  // (entries and their list with no glue to take a line up: no page end
  // after the edit is where it was)
  const src = document((n) => (n % 9 === 1 ? `\\addcontentsline{toc}{section}{Topic ${n}}` : '') + paragraph(n),
    ['\\makeatletter\\@starttoc{toc}\\makeatother', '']);
  const chain = await boot('contents', src);
  chain.reader = await pageOf(chain, 30);
  const typed = typeAt(src, 30, LINES);
  assert.equal(chain.resume(typed).mode, 'resumed');
  await until(() => chain.err || chain.cuts.length === 1 || chain.lastRejectReason ||
    chain.info().cutWaves.refused, 'the pages around the reader');
  const cut = chain.cuts[0];
  assert.ok(cut, `the pages were shown (${JSON.stringify(chain.info().cutWaves)})`);
  assert.ok(!cut.pages.includes(1), 'the page of the contents is left to the wave');
  assert.deepEqual(cut.changedPages, cut.pages.filter((page) => page >= cut.fromPage));
  assert.equal(cut.changedPages.at(-1), cut.cutAt);
  await assertPagesOf(cut, typed, 'contents');
  await ended(chain);
});

// What the pages may print of the text after them is not known when they
// are shipped: where they read any of it, they wait for the wave.
const typeIn30 = (src) => typeAt(src, 30, LINES);
for (const [name, src, type, why] of [
  // (a longer one: the replay is still reading when the pages are looked at)
  ['a page number of a label after them', document((n) => (n === 5 ? paragraph(n).replace('Start', 'Start (see page \\pageref{far})')
    : n === 200 ? `\\label{far}${paragraph(n)}` : paragraph(n)), [], 240), typeIn30, 'aux-after'],
  // (a digit typed into the number a counter is set to: every label after it has another value)
  ['counters the edit changed', document((n) => (n === 30 ? headed(n).replace('Start', 'Start\\setcounter{section}{4}') : headed(n))),
    (src) => src.replace('\\setcounter{section}{4}', '\\setcounter{section}{41}'), 'counters'],
  ['a contents file read on the way', document((n) => (n % 9 === 1 ? `\\addcontentsline{toc}{section}{Topic ${n}}` : '') + paragraph(n) +
    (n === 32 ? '\n\\makeatletter\\@starttoc{toc}\\makeatother\n' : '')), typeIn30, 'contents-read'],
]) {
  test(`no page is shown ahead of the wave: ${name}`, opts, async () => {
    const chain = await boot(why, src);
    chain.reader = await pageOf(chain, 30);
    assert.equal(chain.resume(type(src)).mode, 'resumed');
    await until(() => chain.err || chain.info().cutWaves.refused || chain.cuts.length ||
      chain.lastRejectReason || (chain.done && chain.info().waveReady === true), 'the cut');
    assert.equal(chain.cuts.length, 0);
    assert.equal(chain.info().cutWaves.made, 1, 'the replay met the displayed run nowhere');
    assert.equal(chain.info().cutWaves.refused, why);
    await ended(chain);
    assert.equal(chain.cuts.length, 0);
  });
}
