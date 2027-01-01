// The fonts a chapter loaded, held ahead of the next one
// (engine/checkpoint/font-home.js), with real TeX: a chapter whose first job
// ran in the spare that had loaded them is the chapter laid out from a state
// that holds none, block for block, and loads none of them itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { drain } from '../tools/harness.mjs';
import { texReady } from './helpers/paper-compare.js';

// (the memory free when the fonts are asked for: the tests say how much, and do not ask the system)
const FREE = 2 * 2 ** 30;
const needsTeX = { skip: (!texReady && 'lualatex not installed') || (process.platform === 'win32' && 'jobs name no fonts on Windows') };

const words = 'The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. ';
// paragraphs in faces of their own (a size the class has not loaded), so the chapter loads fonts in more than one block
const chapter = (tag, n, faces) => Array.from({ length: n }, (_, i) =>
  `${i % 6 === 0 ? `\\section{${tag} section ${i / 6 + 1}}\\label{sec:${tag}${i / 6 + 1}}\n` : ''}${tag}P${i + 1}X ` +
  `${i === 2 ? `See~\\ref{sec:${tag}2}. ` : ''}${faces[i % faces.length](words.repeat(3))}`).join('\n\n');
const plainFace = (text) => text;
const face = (switches) => (text) => `{${switches} ${text}}`;
// (a font the document defines itself, by its file name: in both chapters, at one size)
const own = face('\\font\\tdomtestown=cmss10 at 11.5pt \\tdomtestown');
const one = chapter('A', 12, [plainFace]);
const two = chapter('B', 18, [plainFace, face('\\large\\itshape'), face('\\large\\bfseries'), face('\\small\\ttfamily'), own]);
const three = chapter('C', 18, [plainFace, face('\\large\\itshape'), face('\\Large\\scshape'), face('\\footnotesize\\sffamily'), own]);
// (a font the document makes for itself, as a package's Lua does, under a
// name TeX finds no file for: asked for by that name, TeX stumbles)
const made = face('\\directlua{local f = font.read_tfm("cmr10", 11 * 65536) f.name = "tdomtestmade" local id = font.define(f) ' +
  'fonts.hashes.identifiers[id] = f pdf.mapline("+tdomtestmade CMR10 <cmr10.pfb") font.current(id)}');
const four = chapter('D', 8, [made, face('\\large\\itshape'), plainFace]);
const names = ['one', 'two', 'three'];
// A book of chapter files: the chapters come first, as where Live shows one
// chapter of a long book (the others are empty, and the block a move changes
// first is the one the root's checkpoint stands in front of). `front`: with
// lines of the root's own before them.
const rootOf = (preamble, front = false) => `\\documentclass{article}\n${preamble}\\begin{document}\n` +
  (front ? 'A word before the chapters.\n\n\\section{Front}\\label{front}\n\nMore of the front.\n\n' : '') +
  '\\input{one}\n\n\\input{two}\n\n\\input{three}\n\n\\section{Tail}\\label{tail}\nThe tail, after~\\ref{sec:A1}\\ref{sec:B1}\\ref{sec:C1}.\n\\end{document}\n';
// TeX's own fonts, and fonts luaotfload loads (as a book set in OpenType fonts does)
const KINDS = [['tfm', ''], ['otf', '\\usepackage{fontspec}\n']];

const settled = (engine) => engine.blocks.every((block) => !block.galley?.tdomUnset) && !engine.coldDirty.size;
const row = (block) => [block.text.slice(0, 24), block.galleyHash, JSON.stringify(block.stateVec ?? null)];
// what the reader is shown, and what every block came to: by its text, not by its id
const shown = (engine) => ({
  lines: engine.pages.map((page) => page.draw.map((d) => Math.round(d.y * 10)).join(' ')),
  blocks: engine.blocks.map(row),
  labels: [...engine.labelTable].sort(),
});
const loads = (engine, tag) => engine.blocks.filter((block) => block.text.includes(`${tag}P`))
  .reduce((sum, block) => sum + (block.galley?.fontLoads ?? 0), 0);
// (the spare is made once its checkpoint has had nothing to do for a moment, and loads a handful of small fonts)
const spareLoads = () => delay(1500);

async function withBook(preamble, texts, run, { book = false, front = false, idle = 0 } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'tdom-font-home-'));
  const dir = path.join(base, 'doc');
  mkdirSync(dir, { recursive: true });
  const engine = new CheckpointEngine({ workDir: path.join(base, 'work') });
  engine.canonical.schedule = () => {};
  engine.readerRestMs = 0;
  // (how long the engine waits before it asks by itself; a test that asks when it wants to: an hour)
  engine.fontHomeIdleMs = idle;
  engine.fontHomeFree = () => FREE;
  const files = names.map((name) => path.join(dir, `${name}.tex`));
  const put = (next) => next.forEach((text, i) => writeFileSync(files[i], text));
  // As the host moves Live: one chapter file is emptied and another filled.
  // Returns what the chapter's blocks were the moment the move was answered:
  // laid out by the walk that began in the spare, before anything behind it
  // lays them out again from a state that holds no fonts ahead.
  const move = async (next, place) => {
    put(next);
    const at = next.findIndex(Boolean);
    engine.noteReader({ file: files[at], offset: next[at].indexOf(place) });
    await engine.refresh({ changed: files });
    const laid = engine.blocks.filter((block) => block.galley && !block.galley.tdomUnset);
    // (a block that names a label further down is laid out once more when its value is known)
    const first = { blocks: laid.filter((block) => !block.text.includes('\\ref')).map(row), loads: laid.reduce((sum, block) => sum + (block.galley.fontLoads ?? 0), 0),
      spare: laid.find((block) => block.galley.spare?.home)?.galley.spare.home ?? null };
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    return first;
  };
  try {
    put(texts);
    await engine.setDocumentContext({ docDir: dir });
    // (the host says so before the open: server.js /open, `book`)
    engine.canonical.partOfBook = book;
    // (and names the reader's place for the walk that opens the document)
    await engine.open(rootOf(preamble, front), 'main.tex', { reader: { file: files[texts.findIndex(Boolean)], offset: 0 } });
    await drain(engine, 60_000);
    return await run(engine, move, files);
  } finally {
    await engine.close();
    rmSync(base, { recursive: true, force: true });
  }
}
// (said when the checkpoint is not told: why)
const why = (engine) => JSON.stringify({ start: engine.fontHome?.start, standing: [...engine.checkpoints.keys()].sort((x, y) => x - y).slice(0, 6),
  sameRoot: engine.fontHome?.root === (engine.checkpoints.get(0) ?? null), stale: !!engine.checkpoints.get(engine.fontHome?.start)?.vstale,
  busy: [!!engine.updating, !!engine.warming, !!engine.opening, engine.editPending ?? 0, engine.keystrokePending ?? 0, engine.renderWant?.size ?? 0, engine.renderBusy?.size ?? 0],
  unset: engine.blocks.filter((block) => block.galley?.tdomUnset || !block.galley).length, lines: engine.fontHome?.lines.length,
  listed: engine.blocks.filter((block) => block.galley?.fontList || block.galley?.fontHome).length, sent: !!engine.fontHome?.sent });
// every block the walk had laid out is the block of the chapter opened afresh
const sameBlocks = (first, whole, what) => {
  const known = new Set(whole.blocks.map((cells) => cells.join('\u0000')));
  assert.ok(first.blocks.length > 0, what);
  for (const cells of first.blocks) assert.ok(known.has(cells.join('\u0000')), `${what}: ${cells[0]}`);
};

const whole = {};

for (const [kind, preamble] of KINDS) {
  test(`${kind}: opened on it, a chapter loads its fonts itself`, needsTeX, async () => {
    const [wholeTwo, loadsTwo] = await withBook(preamble, ['', two, ''], async (engine) => [shown(engine), loads(engine, 'B')]);
    const [wholeThree, loadsThree] = await withBook(preamble, ['', '', three], async (engine) => [shown(engine), loads(engine, 'C')]);
    assert.ok(loadsTwo >= 3 && loadsThree >= 3, `${loadsTwo} and ${loadsThree} fonts`);
    whole[kind] = { wholeTwo, loadsTwo, wholeThree, loadsThree };
  });

  test(`${kind}: moved to in the spare that holds the fonts, it is the same chapter and loads none of them`, needsTeX, async () => {
    const { wholeTwo, wholeThree, loadsThree } = whole[kind];
    await withBook(preamble, [one, '', ''], async (engine, move) => {
      engine.fontHomeNow();
      assert.equal(engine.fontHome?.asked ?? 0, 0, 'a document nobody called a chapter of a book is asked for nothing when it is opened');
      let first = await move(['', two, ''], 'BP2X');
      const home = engine.fontHome;
      assert.equal(home.moves, 1);
      assert.equal(home.start, 0, 'the move began at the root\'s checkpoint');
      assert.equal(first.spare, null);
      assert.deepEqual(shown(engine), wholeTwo, 'the first move loads them as before');
      const count = engine.checkpoints.size;
      // (the engine asks by itself once the chapter has settled: here, with no wait, it may have)
      engine.fontHomeNow();
      assert.equal(home.asked, 1, `the checkpoint the move began at is told its fonts ${why(engine)}`);
      assert.equal(engine.fontHomeNow(), false, 'once');
      assert.equal(engine.checkpoints.size, count, 'no more checkpoints than before');
      await spareLoads();

      // the next chapter shares some of its faces with this one
      first = await move(['', '', three], 'CP2X');
      assert.ok(first.spare?.lines > 0, 'its first job ran in the spare that had them');
      assert.equal(first.spare.failed ?? null, null);
      assert.ok(first.spare.fonts >= 3, `${first.spare.fonts} fonts`);
      assert.ok(first.spare.kb <= FREE / 4 / 3 / 1024, `${first.spare.kb} KB`);
      sameBlocks(first, wholeThree, 'laid out in the spare\'s state');
      assert.ok(first.loads < loadsThree, `${first.loads} of ${loadsThree} fonts loaded by the chapter itself`);
      assert.deepEqual(shown(engine), wholeThree, 'the same pages, blocks, exit states and labels as loaded afresh');
      engine.fontHomeNow();
      assert.equal(home.asked, 2, 'the spare is the walk\'s now: the checkpoint is told again');
      assert.equal(home.used, 1);
      assert.equal(home.last.lines, home.last.of, 'the spare had read all it was asked for');
      assert.equal(home.again, 0, 'TeX found every one of them again by its name');
      await spareLoads();

      // its own faces are held too now: back in the chapter before, nothing is loaded
      first = await move(['', two, ''], 'BP2X');
      sameBlocks(first, wholeTwo, 'laid out in the spare\'s state');
      assert.equal(first.loads, 0, 'the chapter loaded none itself');
      assert.deepEqual(shown(engine), wholeTwo);
      engine.fontHomeNow();
      assert.equal(home.used, 2);
      assert.equal(home.again, 0);
      assert.equal(home.refused.size, 0);
      assert.equal(engine.checkpoints.size, count);
    });
  });
}

test('opened as one chapter of a long book, the first move begins in the spare too', needsTeX, async () => {
  const { wholeThree, loadsThree } = whole.tfm;
  await withBook('', ['', two, ''], async (engine, move) => {
    engine.fontHomeNow();
    assert.equal(engine.fontHome.asked, 1, `the checkpoint the open began at is told the fonts of the chapter in front ${why(engine)}`);
    assert.equal(engine.fontHome.moves, 0);
    await spareLoads();
    const first = await move(['', '', three], 'CP2X');
    assert.ok(first.spare?.lines > 0);
    sameBlocks(first, wholeThree, 'laid out in the spare\'s state');
    assert.ok(first.loads < loadsThree, `${first.loads} of ${loadsThree}`);
    assert.deepEqual(shown(engine), wholeThree);
  }, { book: true });
});

test('typed in, or left, while the spare loads its fonts: the chapter is the one typed in, and the next one the same', needsTeX, async () => {
  const { wholeTwo, wholeThree } = whole.tfm;
  const typed = two.replace('BP5X ', 'BP5X typed in the middle of it ');
  const wholeTyped = await withBook('', ['', typed, ''], async (engine) => shown(engine));
  assert.notDeepEqual(wholeTyped.blocks, wholeTwo.blocks);
  await withBook('', [one, '', ''], async (engine, move, files) => {
    await move(['', two, ''], 'BP2X');
    engine.fontHomeNow();
    assert.equal(engine.fontHome.asked, 1);
    writeFileSync(files[1], typed);
    await engine.refresh({ changed: [files[1]] });
    await drain(engine, 60_000);
    assert.ok(settled(engine));
    assert.deepEqual(shown(engine), wholeTyped, 'the update did not wait for the spare, and came to the same chapter');
    // (asked again, and left at once: the job comes while the spare is at its fonts)
    engine.fontHomeNow();
    await move(['', '', three], 'CP2X');
    assert.deepEqual(shown(engine), wholeThree);
    engine.fontHomeNow();
    await move(['', two, ''], 'BP2X');
    assert.deepEqual(shown(engine), wholeTwo);
  });
});

test('with a share that one font uses up, the spare holds a part and the chapter is still the same', needsTeX, async () => {
  const { wholeThree } = whole.tfm;
  const before = process.env.TDOM_FONT_HOME_SHARE;
  process.env.TDOM_FONT_HOME_SHARE = String((64 * 1024) / FREE); // 64 KB
  try {
    await withBook('', [one, '', ''], async (engine, move) => {
      await move(['', two, ''], 'BP2X');
      engine.fontHomeNow();
      assert.equal(engine.fontHome.asked, 1);
      await spareLoads();
      const first = await move(['', '', three], 'CP2X');
      assert.ok(first.spare && first.spare.lines < engine.fontHome.lines.length, `${first.spare?.lines} of ${engine.fontHome.lines.length} lines`);
      sameBlocks(first, wholeThree, 'laid out in the state of a spare that held a part');
      assert.deepEqual(shown(engine), wholeThree);
    });
  } finally {
    if (before === undefined) delete process.env.TDOM_FONT_HOME_SHARE;
    else process.env.TDOM_FONT_HOME_SHARE = before;
  }
});

test('keys in the block a move begins at: the spare that held the fonts leaves the block\'s own list as it was', needsTeX, async () => {
  const HOUR = 3_600_000;
  let text = one;
  const wholeTyped = await withBook('', [one.replace('AP1X ', 'AP1X k5 '), '', ''], async (engine) => shown(engine));
  await withBook('', [one, '', ''], async (engine, move, files) => {
    const ask = () => {
      engine.fontHomeIdleMs = 0;
      const told = engine.fontHomeNow();
      engine.fontHomeIdleMs = HOUR;
      return told;
    };
    // a key in the first paragraph of the chapter: what its job said, the moment it was answered
    const key = async (n) => {
      text = text.replace(/AP1X (k\d+ )?/, `AP1X k${n} `);
      writeFileSync(files[0], text);
      await engine.refresh({ changed: [files[0]] });
      const at = engine.blocks.findIndex((block) => block.text.includes(`AP1X k${n} `));
      const galley = { ...engine.blocks[at].galley };
      await drain(engine, 60_000);
      assert.ok(settled(engine));
      await spareLoads();
      return { at, galley };
    };
    assert.equal(ask(), true, `the checkpoint the open began at is told the chapter's fonts ${why(engine)}`);
    await spareLoads();
    // the first key's job is the spare's, and loads nothing
    let typed = await key(1);
    assert.equal(typed.at, engine.fontHome.start, 'the paragraph is in the block the open began at');
    assert.ok(typed.galley.spare?.home?.lines > 0, 'the key\'s job ran in the spare that held the fonts');
    assert.equal(typed.galley.fontLoads, 0);
    // The next keys' spares hold none ahead: the second key's job loads the
    // block's own fonts (once: nobody has listed them for this point yet),
    // and from then on they are listed and its spares load them.
    typed = await key(2);
    assert.equal(typed.galley.spare?.home ?? null, null);
    typed = await key(3);
    assert.equal(typed.galley.fontLoads, 0, 'the block\'s fonts are listed for its spares');
    const listed = typed.galley.fontList;
    assert.ok(listed, 'and the job says which');
    // Asked again, the checkpoint keeps a spare with the fonts ahead; a key
    // that takes it finds them all there, and the list stays the block's.
    assert.equal(ask(), true);
    await spareLoads();
    typed = await key(4);
    assert.ok(typed.galley.spare?.home?.lines > 0);
    assert.equal(typed.galley.fontLoads, 0);
    assert.equal(typed.galley.fontList, listed, 'it lists the fonts the block\'s spares are to load, though it loaded none itself');
    typed = await key(5);
    assert.equal(typed.galley.spare?.home ?? null, null);
    assert.equal(typed.galley.fontLoads, 0, 'the key after it loads none either');
    assert.equal(engine.fontHome.again, 0);
    assert.deepEqual(shown(engine), wholeTyped, 'and the chapter is the one typed in');
  }, { book: true, idle: HOUR });
});

test('a font TeX finds no file for: the spare stumbles on it and holds those before it, and the block that makes it keeps its list', needsTeX, async () => {
  const HOUR = 3_600_000;
  let text = four;
  const wholeTyped = await withBook('', [four.replace('DP1X ', 'DP1X k5 '), '', ''], async (engine) => shown(engine));
  await withBook('', [four, '', ''], async (engine, move, files) => {
    const ask = () => {
      engine.fontHomeIdleMs = 0;
      const told = engine.fontHomeNow();
      engine.fontHomeIdleMs = HOUR;
      return told;
    };
    const key = async (n) => {
      text = text.replace(/DP1X (k\d+ )?/, `DP1X k${n} `);
      writeFileSync(files[0], text);
      await engine.refresh({ changed: [files[0]] });
      const at = engine.blocks.findIndex((block) => block.text.includes(`DP1X k${n} `));
      const galley = { ...engine.blocks[at].galley };
      await drain(engine, 60_000);
      assert.ok(settled(engine));
      await spareLoads();
      return { at, galley };
    };
    // two keys in the paragraph that makes the font: its list is left for the spares of its point
    await key(1);
    let typed = await key(2);
    assert.equal(typed.at, engine.fontHome.start, 'the paragraph is in the block the open began at');
    const listed = typed.galley.fontList;
    const its = listed?.split('\n').find((line) => line.endsWith(' tdomtestmade'));
    assert.ok(its, `the block lists the font it made: ${listed}`);
    const loads = typed.galley.fontLoads;
    assert.ok(loads >= 1, 'and makes it in every job');
    // the checkpoint is told the chapter's fonts, that one among them
    assert.equal(ask(), true, `the checkpoint the open began at is told the chapter's fonts ${why(engine)}`);
    const at = engine.fontHome.sent.lines.indexOf(its) + 1;
    assert.ok(at >= 1 && at < engine.fontHome.sent.lines.length, 'with others after it');
    await spareLoads();
    // the next key's job is the spare's: it had stumbled there, and is as good for the job
    typed = await key(3);
    assert.deepEqual([typed.galley.spare?.home?.lines, typed.galley.spare?.home?.failed], [at, at], 'the spare read up to the font it stumbled on');
    assert.equal(typed.galley.fontList, listed, 'the block\'s list is as it was: the font is on it once');
    typed = await key(4);
    assert.equal(typed.galley.spare?.home ?? null, null);
    assert.equal(typed.galley.fontLoads, loads, 'and its spares still load the others ahead');
    assert.equal(typed.galley.fontList, listed);
    // asked again, the font is left out and the spare reads the rest
    assert.equal(ask(), true);
    assert.ok(engine.fontHome.refused.has(its), 'the font is not asked for again');
    assert.equal(engine.fontHome.again, 0, 'no font the spare held was loaded again');
    const rest = engine.fontHome.sent.lines.length;
    assert.ok(!engine.fontHome.sent.lines.includes(its) && rest >= at);
    await spareLoads();
    typed = await key(5);
    assert.deepEqual([typed.galley.spare?.home?.lines, typed.galley.spare?.home?.failed ?? null], [rest, null], 'the spare read them all');
    assert.equal(typed.galley.fontList, listed);
    assert.deepEqual(shown(engine), wholeTyped, 'and the chapter is the one typed in');
  }, { book: true, idle: HOUR });
});

test('a book with lines of its own in front of its chapters: wherever the move begins, the chapter is the same', needsTeX, async () => {
  const opts = { front: true };
  const wholeTwo = await withBook('', ['', two, ''], async (engine) => shown(engine), opts);
  const wholeThree = await withBook('', ['', '', three], async (engine) => shown(engine), opts);
  await withBook('', [one, '', ''], async (engine, move) => {
    await move(['', two, ''], 'BP2X');
    assert.deepEqual(shown(engine), wholeTwo);
    // (asked only when the checkpoint in front of the chapter is one that stays)
    engine.fontHomeNow();
    await spareLoads();
    const first = await move(['', '', three], 'CP2X');
    sameBlocks(first, wholeThree, 'as it was laid out');
    assert.deepEqual(shown(engine), wholeThree);
    engine.fontHomeNow();
    await spareLoads();
    await move(['', two, ''], 'BP2X');
    assert.deepEqual(shown(engine), wholeTwo);
    assert.equal(engine.fontHome.again, 0);
  }, opts);
});
