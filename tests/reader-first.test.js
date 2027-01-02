// A long chapter was shown only once every block of it was typeset: 10 s for
// one of 19 pages, on top of the preamble, and nothing typed in it could be
// seen before. The host names the place the reader is at (the caret, or the
// head of the file in front), and the walk that opens the document or moves
// to another chapter stops once that page is closed. The rest is typeset
// behind it, one block at a time for a keystroke that waits
// (engine/checkpoint/reader-first.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady } from './helpers/paper-compare.js';

const needsTeX = { skip: !texReady && 'lualatex not installed' };

const words = 'The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. ';
const chapter = (tag, n, extra = {}) => Array.from({ length: n }, (_, i) =>
  `${i % 10 === 0 ? `\\section{${tag} section ${i / 10 + 1}}\\label{sec:${tag}${i / 10 + 1}}\n` : ''}${extra[i] ?? ''}${tag}P${i + 1}X ${words.repeat(4)}`).join('\n\n');
const doc = (body) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;

const linesOf = (engine) => engine.pages.map((page) => page.draw.map((d) => `${d.u?.blockId}:${Math.round(d.y * 10)}`).join(' '));
const settled = (engine) => engine.blocks.every((block) => !block.galley?.tdomUnset) && !engine.coldDirty.size;

// The grid of a long chapter. At the ceiling an engine has when none is named
// (64, or what the memory free allows) every boundary of these 60 blocks is
// on the grid: the ones the reader's place pins stand there whether it pins
// them or not, and a count of them says nothing.
const CEILING = 8;

async function withEngine(run) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-reader-first-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  engine.readerRestMs = 0;
  engine.checkpointCeiling = engine.maxCheckpoints = CEILING;
  try { return await run(engine); } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const at = (source, text) => ({ file: 'main.tex', offset: source.indexOf(text) });
const type = (engine, after, text) => {
  const offset = engine.getSource().indexOf(after) + after.length;
  return engine.edit(offset, offset, text);
};

let whole;
const source = doc(chapter('A', 60, { 4: 'See section~\\ref{sec:A6}. ' }));

test('an opened chapter shows the closed pages up to the reader first, and the rest is the same as in one walk', needsTeX, async () => {
  whole = await withEngine(async (engine) => {
    const report = await engine.open(source);
    assert.equal(report.layoutUnfinished, undefined, 'without a place named the walk is whole');
    await drain(engine, 60_000);
    return linesOf(engine);
  });
  assert.ok(whole.length >= 6, `${whole.length} pages`);
  await withEngine(async (engine) => {
    const report = await engine.open(source, 'main.tex', { reader: at(source, 'AP14X') });
    assert.equal(report.layoutUnfinished, true);
    assert.equal(report.stats.pageCount, engine.pages.length);
    const home = engine.pages.find((page) => page.draw.some((d) => engine.blocksById?.get?.(d.u?.blockId)?.text?.includes('AP14X') ||
      engine.blocks.find((block) => block.id === d.u?.blockId)?.text.includes('AP14X')));
    assert.ok(home, 'the page of the reader is there');
    assert.ok(engine.pages.length < whole.length - 1, `${engine.pages.length} of ${whole.length}`);
    // (the one line that names a section of the rest is typeset again with its number)
    assert.deepEqual(linesOf(engine), whole.slice(0, engine.pages.length));
    const last = [];
    engine.onDeferredUpdate = (update) => last.push(update);
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    assert.equal(last.at(-1).layoutUnfinished, undefined);
    assert.deepEqual(linesOf(engine), whole);
    const naming = engine.blocks.find((block) => block.text.includes('AP5X'));
    assert.ok(JSON.stringify(naming.galley.items).includes('6'), 'the number of a section laid out later');
    assert.equal(engine.labelTable.get('sec:A6'), '6');
  });
});

test('a key typed while the rest is left replays its own block only, and what is left is typeset after it', needsTeX, async () => {
  await withEngine(async (engine) => {
    await engine.open(source, 'main.tex', { reader: at(source, 'AP14X') });
    const index = engine.blocks.findIndex((block) => block.text.includes('AP14X'));
    assert.ok(engine.checkpoints.has(index), 'the boundary before the block of the reader is kept');
    const report = await type(engine, 'AP14X', ' typed');
    assert.ok(report.stats.blocksTypeset <= 3, `${report.stats.blocksTypeset} blocks`);
    assert.equal(report.layoutUnfinished, true);
    assert.ok(report.dirtyPages.length >= 1);
    // while the rest is being typeset: it gives way
    let walking = 0;
    const deadline = Date.now() + 20_000;
    while (!(engine.progress?.phase === 'typeset') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
    if (engine.updating) walking = 1;
    const second = await type(engine, 'AP14X typed', ' again');
    assert.ok(second.stats.blocksTypeset <= 3, `${second.stats.blocksTypeset} blocks`);
    if (walking) assert.ok(second.layoutUnfinished, 'the walk of the rest stopped for the key');
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    assert.ok(engine.getSource().includes('AP14X typed again'));
    const third = await type(engine, 'AP14X typed again', ' on');
    assert.ok(third.stats.blocksTypeset <= 3, 'and the reader keeps the boundary once all is laid out');
    await drain(engine, 60_000);
    const settledLines = linesOf(engine);
    const same = await withEngine(async (other) => {
      await other.open(engine.getSource());
      await drain(other, 60_000);
      return linesOf(other).map((line) => line.replace(/b\d+:/g, ''));
    });
    assert.deepEqual(settledLines.map((line) => line.replace(/b\d+:/g, '')), same);
  });
});

test('the first key does not replay the chapter for the pictures of the reader\'s page', needsTeX, async () => {
  const formulas = doc(chapter('A', 60, Object.fromEntries([9, 20, 24, 26, 28, 30].map((i) => [i, '\\[ \\int_0^1 x^2\\,dx = \\frac13 \\] ']))));
  await withEngine(async (engine) => {
    await engine.open(formulas, 'main.tex', { reader: at(formulas, 'AP28X') });
    const index = engine.blocks.findIndex((block) => block.text.includes('AP28X'));
    const page = engine.pages.find((p) => p.draw.some((d) => d.u?.blockId === engine.blocks[index].id));
    const drawn = engine.blocks.flatMap((block, k) => (block.needsRender && page.draw.some((d) => d.u?.blockId === block.id) ? [k] : []));
    assert.ok(drawn.some((k) => k < index), 'a formula stands above the line on its page');
    for (const k of drawn) assert.ok(engine.checkpoints.has(k), `the boundary before block ${k} of ${drawn} is kept`);
    // (the grid's, and the eight an edit pins: not one for every block the walk went through)
    assert.ok(engine.checkpoints.size <= CEILING + 8, `${engine.checkpoints.size} boundaries`);
    await type(engine, 'AP28X', ' typed');
    assert.ok(engine.lastWalkTrace.from >= drawn[0], `from ${engine.lastWalkTrace.from}, the reader's block is ${index}`);
    await drain(engine, 60_000);
    assert.ok(settled(engine));
  });
});

test('the rest of the chapter waits for the pictures of the reader\'s page', needsTeX, async () => {
  const formulas = doc(chapter('A', 60, Object.fromEntries([9, 20, 24, 26, 28, 30].map((i) => [i, '\\[ \\int_0^1 x^2\\,dx = \\frac13 \\] ']))));
  await withEngine(async (engine) => {
    await engine.open(formulas, 'main.tex', { reader: at(formulas, 'AP28X') });
    const left = () => engine.blocks.filter((block) => block.galley?.tdomUnset === true).length;
    const before = left();
    assert.ok(before > 0);
    const held = engine.readerHold.map((k) => engine.blocks[k]).filter((block) => block.needsRender && !block.galley.tdomUnset);
    assert.ok(held.length >= 1, 'the page has pictures to draw');
    const drawn = (block) => [...engine.chunks.values()].some((chunk) => chunk.forGalley === block.galleyHash);
    const deadline = Date.now() + 20_000;
    while (left() === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
    assert.ok(left() < before, 'the rest is typeset');
    assert.deepEqual(held.map(drawn), held.map(() => true), 'after the pictures');
    await drain(engine, 60_000);
    assert.ok(settled(engine));
  });
});

test('a chapter the reader leaves while it is laid out is not laid out as far as their page', needsTeX, async () => {
  await withEngine(async (engine) => {
    const opening = engine.open(source, 'main.tex', { reader: at(source, 'AP40X') });
    const deadline = Date.now() + 60_000;
    while (!(engine.progress?.phase === 'typeset') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    engine.noteReader({ ...engine.reader, gone: true });
    const report = await opening;
    assert.equal(report.layoutUnfinished, true);
    assert.ok(report.stats.blocksTypeset < 30, `${report.stats.blocksTypeset} blocks`);
    // (nothing took its place: what is left is typeset behind it, as ever)
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    assert.deepEqual(linesOf(engine), whole);
  });
});

test('a key in the part that is left lays out its own page', needsTeX, async () => {
  await withEngine(async (engine) => {
    await engine.open(source, 'main.tex', { reader: at(source, 'AP2X') });
    const pages = engine.pages.length;
    const report = await type(engine, 'AP33X', ' typed');
    assert.ok(engine.pages.length > pages);
    assert.ok(engine.pages.some((page) => page.draw.some((d) => engine.blocks.find((b) => b.id === d.u?.blockId)?.text.includes('AP33X typed'))));
    assert.equal(report.layoutUnfinished, true);
    await drain(engine, 60_000);
    assert.equal(engine.pages.length, whole.length);
  });
});

test('another chapter is shown from the reader\'s page, with its own definitions', needsTeX, async () => {
  // (as the host moves Live: the root stays, one chapter file is emptied and another filled)
  const one = chapter('A', 60);
  const two = `\\newcommand\\hello{Hello}\n\n${chapter('B', 60, { 40: '\\hello\\ ', 2: 'See~\\ref{sec:B1} and~\\ref{sec:B5}. ' })}`;
  const root = doc('\\input{one}\n\n\\input{two}\n\n\\section{Tail}\\label{tail}\\ifdefined\\hello\\hello\\else none\\fi');
  const plain = (engine) => linesOf(engine).map((line) => line.replace(/b\d+:/g, ''));
  const inDir = (texts, run) => withEngine(async (engine) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tdom-reader-doc-'));
    const put = ([a, b]) => {
      writeFileSync(path.join(dir, 'one.tex'), a);
      writeFileSync(path.join(dir, 'two.tex'), b);
    };
    try {
      put(texts);
      await engine.setDocumentContext({ docDir: dir });
      return await run(engine, dir, put);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const lines = await inDir(['', two], async (engine) => {
    await engine.open(root);
    await drain(engine, 60_000);
    return plain(engine);
  });
  await inDir([one, ''], async (engine, dir, put) => {
    await engine.open(root);
    await drain(engine, 60_000);
    put(['', two]);
    engine.noteReader({ file: path.join(dir, 'two.tex'), offset: two.indexOf('BP12X') });
    const report = await engine.refresh({ changed: [path.join(dir, 'one.tex'), path.join(dir, 'two.tex')] });
    assert.equal(report.layoutUnfinished, true);
    assert.ok(engine.pages.length < lines.length - 1, `${engine.pages.length} of ${lines.length}`);
    assert.equal(engine.reader, null, 'the place was for this walk');
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    assert.deepEqual(plain(engine), lines);
    const naming = engine.blocks.find((block) => block.text.includes('BP3X'));
    assert.deepEqual([engine.labelTable.get('sec:B1'), engine.labelTable.get('sec:B5')], ['1', '5']);
    assert.ok(!JSON.stringify(naming.galley.items).includes('??'));
    const tail = engine.blocks.find((block) => block.text.includes('\\section{Tail}'));
    assert.ok(JSON.stringify(tail.galley.items).includes('Hello'), 'the block after the chapter follows its definition');
  });
});
