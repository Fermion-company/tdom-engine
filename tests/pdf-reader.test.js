// PdfReader — pdf.js on a thread of its own.
// Parsing a finished PDF and building its fonts takes 100-250 ms for a
// book, in stretches that cannot be interrupted. On the thread that answers
// keystrokes that was a key held for as long whenever a replay or a compile
// landed while the user typed. The reader reads the same things on another
// thread, and on this one only where such a thread cannot be had.
// Compiles a real PDF with lualatex; skipped without a TeX installation.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { PdfReader } from '../engine/checkpoint/pdf-reader.js';
import { PdfDesk } from '../engine/checkpoint/pdf-desk.js';

const execFileP = promisify(execFile);
const WORK = process.env.TDOM_TEST_WORK_ROOT
  ? path.join(process.env.TDOM_TEST_WORK_ROOT, '.tdom-pdf-reader-test')
  : fileURLToPath(new URL('../.tdom-pdf-reader-test', import.meta.url));
const WEB = fileURLToPath(new URL('../web/pdfjs/', import.meta.url));
const OPTIONS = {
  specifier: pathToFileURL(path.join(WEB, 'pdf.min.mjs')).href,
  workerSrc: pathToFileURL(path.join(WEB, 'pdf.worker.min.mjs')).href,
};

const available = await execFileP('lualatex', ['--version'], { timeout: 15_000 }).then(() => true, () => false);
const opts = available ? {} : { skip: 'lualatex not installed' };
const PDF = path.join(WORK, 'doc.pdf');

before(async () => {
  if (!available) return;
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'doc.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    'First page, with a rule \\rule{2cm}{0.4pt} and some words.',
    '\\newpage',
    'Second page: $a^2+b^2=c^2$ and more words.',
    '\\newpage',
    'Third page.',
    '\\end{document}',
    '',
  ].join('\n'));
  await execFileP('lualatex', ['-interaction=batchmode', 'doc.tex'], { cwd: WORK, timeout: 120_000 });
});

after(() => {
  rmSync(WORK, { recursive: true, force: true });
});

/** The longest this thread went without a turn while `work` ran (ms). */
async function longestHold(work) {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    const value = await work();
    // (work that never let a timer run held the thread for all of it)
    return { value, longest: Math.max(longest, performance.now() - last) };
  } finally {
    clearInterval(timer);
  }
}

test('a PDF read on the reader\'s thread reads as it does on this one', opts, async () => {
  const reader = new PdfReader(OPTIONS);
  const desk = new PdfDesk(OPTIONS);
  try {
    const count = await reader.ask('count', { file: PDF, papers: true });
    assert.ok(reader.worker, 'the reader has a thread');
    assert.equal(reader.desk, null, 'nothing was read on this thread');
    assert.equal(count.pages, 3);
    assert.equal(count.papers.length, 3);
    assert.deepEqual(count, await desk.handle('count', { file: PDF, papers: true }));
    assert.deepEqual(await reader.ask('count', { file: PDF, papers: false }), { pages: 3, papers: null });

    assert.equal(await reader.ask('open', { key: 'g1', file: PDF }), true);
    const paint = await reader.ask('paint', { key: 'g1', file: PDF, page: 2 });
    assert.ok(paint.items.length > 0, 'the page has painted text');
    assert.deepEqual(paint, await desk.handle('paint', { key: 'g1', file: PDF, page: 2 }));
    const glyphs = await reader.ask('glyphs', { key: 'g1', file: PDF, page: 2 });
    assert.ok(glyphs.length > 10, 'the page has glyph boxes');
    assert.deepEqual(glyphs, await desk.handle('glyphs', { key: 'g1', file: PDF, page: 2 }));
    assert.deepEqual(await reader.ask('glyphsOf', { bytes: readFileSync(PDF), page: 2 }), glyphs);
    assert.equal(await reader.ask('drop', { key: 'g1' }), true);
  } finally {
    await reader.close();
    await desk.close();
  }
});

test('a file that is not a whole PDF, or is not there, is an answer and not the end of the reader', opts, async () => {
  const reader = new PdfReader(OPTIONS);
  try {
    const half = path.join(WORK, 'half.pdf');
    const bytes = readFileSync(PDF);
    writeFileSync(half, bytes.subarray(0, bytes.length >> 1));
    await assert.rejects(reader.ask('count', { file: half, papers: false }));
    await assert.rejects(reader.ask('count', { file: path.join(WORK, 'none.pdf'), papers: false }));
    assert.equal(await reader.ask('open', { key: 'none', file: path.join(WORK, 'none.pdf') }), false);
    assert.equal(await reader.ask('paint', { key: 'none', file: path.join(WORK, 'none.pdf'), page: 1 }), null);
    assert.deepEqual(await reader.ask('count', { file: PDF, papers: false }), { pages: 3, papers: null });
    assert.ok(reader.worker, 'still on its thread');
  } finally {
    await reader.close();
  }
  await assert.rejects(reader.ask('count', { file: PDF }), /closed/);
});

test('where the thread cannot load pdf.js, or is gone, what was asked is read on this thread', opts, async () => {
  // (a build this thread imports and the other cannot is not to be had in
  // a test: the thread is told it has none, and one that is ended mid-way)
  const lost = new PdfReader(OPTIONS);
  try {
    const asked = lost.ask('count', { file: PDF, papers: true });
    await lost.worker.terminate();
    assert.equal((await asked).pages, 3, 'the request the thread took with it is answered');
    assert.ok(lost.desk, 'read on this thread from here on');
    assert.equal(lost.worker, null);
    assert.equal((await lost.ask('count', { file: PDF, papers: false })).pages, 3);
  } finally {
    await lost.close();
  }

  const none = new PdfReader({ specifier: pathToFileURL(path.join(WORK, 'no-such-build.mjs')).href });
  try {
    await assert.rejects(none.ask('count', { file: PDF }), 'the import fails here as it did there');
    assert.ok(none.desk, 'the thread said it has no pdf.js');
  } finally {
    await none.close();
  }

  const saved = process.env.TDOM_PDF_THREAD;
  process.env.TDOM_PDF_THREAD = '0';
  const here = new PdfReader(OPTIONS);
  try {
    assert.equal((await here.ask('count', { file: PDF, papers: false })).pages, 3);
    assert.equal(here.worker, null);
  } finally {
    if (saved === undefined) delete process.env.TDOM_PDF_THREAD; else process.env.TDOM_PDF_THREAD = saved;
    await here.close();
  }
});

test('this thread keeps its turns while the reader parses', opts, async () => {
  // A book: enough pages and fonts that pdf.js works for a while.
  writeFileSync(path.join(WORK, 'book.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    ...Array.from({ length: 240 }, (_, index) =>
      `\\section{Part ${index + 1}} Text \\textit{in italics}, \\textbf{in bold}, \\texttt{in type} and $x_{${index}}^2$.\\newpage`),
    '\\end{document}',
    '',
  ].join('\n'));
  await execFileP('lualatex', ['-interaction=batchmode', 'book.tex'], { cwd: WORK, timeout: 240_000 });
  const book = path.join(WORK, 'book.pdf');
  const read = async (ask) => {
    const count = await ask('count', { file: book, papers: true });
    await ask('paint', { key: 'book', file: book, page: 120 });
    return count.pages;
  };

  const desk = new PdfDesk(OPTIONS);
  await desk.load();
  const here = await longestHold(() => read((op, args) => desk.handle(op, args)));
  await desk.close();

  const reader = new PdfReader(OPTIONS);
  try {
    // (the thread and its pdf.js are up before the measurement, as in a session)
    await reader.ask('count', { file: PDF, papers: false });
    const there = await longestHold(() => read((op, args) => reader.ask(op, args)));
    assert.equal(there.value, here.value);
    assert.ok(there.longest < here.longest / 2,
      `this thread was held ${there.longest.toFixed(1)} ms with the reader's thread, ${here.longest.toFixed(1)} ms without`);
  } finally {
    await reader.close();
  }
});
