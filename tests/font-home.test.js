// A chapter Live moves to loaded the fonts of the chapter before it again,
// every time: they are loaded by the chapter's own blocks and went with
// them. The checkpoint a move begins at is told those fonts once the chapter
// in front is laid out, and the spare continuation it keeps for its next
// keystroke's job (the first job of a move is one) loads them while it waits
// (engine/checkpoint/font-home.js). Here: which fonts are asked for, of
// which checkpoint, when, and what the engine learns from the walk that
// began in such a spare. No TeX runs (font-home-real.test.js does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freemem, totalmem } from 'node:os';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { availableFromVmStat, availableMemory } from '../engine/checkpoint/available-memory.js';
import { askFontHome, fontHomeLater, fontHomeLimitKb, fontHomeStop, fontLinesFrom, noteFontHome, noteFontHomeGalley } from '../engine/checkpoint/font-home.js';

const GIB = 2 ** 30;
// (the memory free when the fonts are asked for: the tests say how much, and do not ask the system)
const FREE = 4 * GIB;
let pids = 100;
const peer = () => ({ sent: [], role: 'ckpt', pid: ++pids,
  send(line) { this.sent.push(line.trim()); }, sendRaw(buf) { this.sent.push(buf.toString()); } });
const asked = (ck) => {
  const at = ck.sent.findLastIndex((line) => /^FONTS \d+ [1-9]/.test(line));
  if (at < 0) return null;
  const [, tag, , limit] = ck.sent[at].split(' ');
  return { tag: Number(tag), limit: Number(limit), lines: ck.sent[at + 1].split('\n') };
};
const count = (ck) => ck.sent.filter((line) => /^FONTS \d+ [1-9]/.test(line)).length;

// Two blocks of the root file, a block of its lines in front of the chapter
// (the one a move changes first), then the chapter's blocks.
// `book`: the host has said the document is one chapter of a long book.
function bookOf(file, lists, book = false) {
  const engine = { blocks: [{ galley: {} }, { galley: {} }, { galley: {} }], docDir: '/doc', file: 'main.tex',
    checkpoints: new Map(), fontHomeIdleMs: 0, fontHomeFree: () => FREE, lastEditAt: 0, renderWant: new Map(), renderBusy: new Map(), reader: null,
    canonical: { partOfBook: book, running: null } };
  engine.root = peer();
  engine.before = peer();
  engine.checkpoints.set(0, engine.root).set(2, engine.before);
  // Live comes to `file`: its blocks are there and not laid out, the host
  // has named the reader's place, and the walk begins at the block in front
  engine.comes = (to, from = 2) => {
    engine.blocks.splice(2, Infinity, {}, { file: to }, { file: to });
    engine.reader = { file: to, offset: 0 };
    engine.front = to;
    noteFontHome(engine, from, 3);
  };
  // ... and is laid out: `first` is what the job of the block in front said
  engine.laid = (next, first = {}) => {
    engine.blocks[2].galley = first;
    noteFontHomeGalley(engine, first);
    engine.blocks.splice(3, Infinity, ...next.map((list) => ({ file: engine.front, galley: list ? { fontList: list } : {} })));
    engine.reader = null;
  };
  engine.comes(file);
  engine.laid(lists);
  askFontHome(engine, FREE); // (the document is open, and has settled)
  return engine;
}

test('the memory the fonts may take is a share of what is free when they are asked for', () => {
  // (a quarter of it for the spare's process, which grows by up to 3 times what Lua's heap does: the heap's part)
  assert.equal(fontHomeLimitKb(16 * GIB), Math.floor(4096 * 1024 / 3));
  assert.equal(fontHomeLimitKb(2 * GIB), Math.floor(512 * 1024 / 3));
  assert.equal(fontHomeLimitKb(GIB / 2), Math.floor(128 * 1024 / 3));
  // (nothing free, or the system did not say)
  assert.equal(fontHomeLimitKb(0), 0);
  assert.equal(fontHomeLimitKb(undefined), 0);
  assert.equal(fontHomeLimitKb(null), 0);
});

test('macOS: free is what can be had without swapping, added up from its page counts', () => {
  const said = ['Mach Virtual Memory Statistics: (page size of 16384 bytes)', 'Pages free:                                5157.',
    'Pages active:                            245338.', 'Pages inactive:                          236862.',
    'Pages speculative:                         2345.', 'Pages wired down:                        150553.',
    'Pages purgeable:                           3105.', '"Translation faults":                2060581712.',
    'File-backed pages:                       181229.', 'Anonymous pages:                         303316.',
    'Pages stored in compressor:              912345.', 'Swapouts:                              9876543.'].join('\n');
  // (not the inactive pages of programs at rest, nor what the compressor holds; and the
  // pages read ahead of a file once, with the file-backed: they are among them)
  assert.equal(availableFromVmStat(said), (5157 + 3105 + 181229) * 16384);
  assert.equal(availableFromVmStat(said.replace(/^File-backed.*$/m, '')), null, 'a count is missing: not a part of the sum');
  assert.equal(availableFromVmStat(''), null);
});

test('the system says how much is free: more than nothing, less than the machine has', async () => {
  const free = await availableMemory();
  assert.ok(Number.isFinite(free) && free > 0 && free < totalmem(), `${free}`);
  // (macOS: the file cache is a part of it, in bytes; what Node calls free there is the untouched pages alone)
  if (process.platform === 'darwin') assert.ok(free > freemem(), `${free} and ${freemem()}`);
});

test('with no test to say how much is free, the system is asked', async () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeFree = undefined;
  engine.fontHomeIdleMs = 1;
  engine.comes('two.tex');
  engine.laid(['9 c']);
  fontHomeLater(engine);
  for (let i = 0; i < 300 && !count(engine.before); i++) await delay(10);
  const limit = asked(engine.before)?.limit;
  assert.ok(limit > 0 && limit < fontHomeLimitKb(totalmem()), `${limit} KB`);
  fontHomeStop(engine);
});

test('the checkpoint is told the share of what is free at that moment: less free, less to hold; none, nothing is asked', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  assert.equal(askFontHome(engine, 0), false);
  assert.equal(askFontHome(engine, undefined), false, 'the system did not say');
  assert.equal(count(engine.before), 0);
  assert.equal(askFontHome(engine, GIB / 4), true);
  assert.equal(asked(engine.before).limit, Math.floor(64 * 1024 / 3));
  // the next move: more is free by then
  engine.comes('one.tex');
  engine.laid(['10 a']);
  assert.equal(askFontHome(engine, 12 * GIB), true);
  assert.equal(asked(engine.before).limit, Math.floor(3072 * 1024 / 3));
});

test('how much is free is asked when the chapter has settled, not when its update ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeIdleMs = 1;
  engine.comes('two.tex');
  engine.laid(['9 c']);
  let free = 8 * GIB;
  let reads = 0;
  engine.fontHomeFree = () => { reads++; return free; };
  engine.updating = true;
  fontHomeLater(engine);
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(1); await turn(); }
  assert.equal(reads, 0, 'the chapter is being laid out');
  // (another program has taken most of it meanwhile)
  free = GIB;
  engine.updating = false;
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(1); await turn(); }
  assert.equal(reads, 1);
  assert.equal(asked(engine.before).limit, fontHomeLimitKb(GIB));
  fontHomeStop(engine);
});

test('what begins while the system is asked (a page to draw, the compile, a key) leaves the checkpoint unasked, and the chapter looked at again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turns = async (n) => { for (let i = 0; i < n; i++) { t.mock.timers.tick(1); await turn(); } };
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeIdleMs = 1;
  engine.comes('two.tex');
  engine.laid(['9 c']);
  // (no update follows a page drawn behind the chapter: nothing but the look itself can look again)
  engine.fontHomeFree = () => { engine.renderWant.set(1, true); return FREE; };
  fontHomeLater(engine);
  await turns(3);
  assert.equal(count(engine.before), 0, 'not asked while the page is drawn');
  assert.notEqual(engine.fontHome.timer, null, 'looked at again');
  engine.renderWant.clear();
  engine.fontHomeFree = () => FREE;
  await turns(2);
  assert.equal(count(engine.before), 1, 'asked once it has settled, with no update in between');
  assert.equal(engine.fontHome.timer, null);
  // and one that is settled at every look and not at any answer uses up its looks, as one found unsettled does
  engine.comes('one.tex');
  engine.laid(['10 a']);
  let reads = 0;
  engine.fontHomeFree = () => { reads++; engine.renderWant.set(1, true); return FREE; };
  fontHomeLater(engine);
  for (let i = 0; i < 120; i++) { engine.renderWant.clear(); t.mock.timers.tick(1); await turn(); }
  assert.equal(reads, 40, 'as many looks as an update is given');
  assert.equal(engine.fontHome.timer, null, 'not looked at for ever');
  engine.renderWant.clear();
  await turns(5);
  assert.equal(count(engine.before), 1);
  fontHomeStop(engine);
});

test('an update that ended while the system was asked looks by itself: the answer asks nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeIdleMs = 1;
  engine.comes('two.tex');
  engine.laid(['9 c']);
  let reads = 0;
  // (the update's end arms a look of its own)
  engine.fontHomeFree = () => { if (++reads === 1) fontHomeLater(engine); return FREE; };
  fontHomeLater(engine);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(reads, 1);
  assert.equal(count(engine.before), 0, 'the look of the update that ended will ask');
  t.mock.timers.tick(1);
  await turn();
  assert.equal(reads, 2);
  assert.equal(count(engine.before), 1);
  fontHomeStop(engine);
});

test('a document Live has not moved in is asked for nothing, and the system is not asked how much is free', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeIdleMs = 1;
  let reads = 0;
  engine.fontHomeFree = () => { reads++; return FREE; };
  engine.laid(['10 a\n12 b']);
  fontHomeLater(engine);
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(1); await turn(); }
  assert.equal(reads, 0);
  assert.equal(count(engine.before) + count(engine.root), 0);
  assert.deepEqual(engine.fontHome.lines, ['10 a', '12 b'], 'what its chapter loaded is kept for the first move');
  fontHomeStop(engine);
});

test('the fonts of a chapter: what its blocks had to load, each once, in their order', () => {
  const blocks = [{ galley: { fontList: '1 x' } }, { galley: { fontList: '10 a\n12 b' } }, { galley: {} }, {},
    { galley: { fontHome: '9 c\n10 a' } }];
  assert.deepEqual(fontLinesFrom(blocks, 1), ['10 a', '12 b', '9 c']);
});

test('a document being opened is asked for nothing; its fonts are kept for the first move', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b', '10 a']);
  assert.equal(askFontHome(engine, FREE), false);
  assert.equal(count(engine.before) + count(engine.root), 0);
  assert.deepEqual(engine.fontHome.lines, ['10 a', '12 b']);
  // (the same chapter laid out again, the place named again: no move)
  engine.comes('one.tex');
  engine.laid(['10 a']);
  assert.equal(askFontHome(engine, FREE), false);
  assert.equal(engine.fontHome.moves, 0);
});

test('after a move, the checkpoint it began at is told the fonts of the chapter in front and of the one left', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b']);
  engine.comes('two.tex');
  engine.laid(['9 c\n10 a', '8 d']);
  assert.equal(askFontHome(engine, FREE), true);
  assert.deepEqual(asked(engine.before), { tag: 3, limit: fontHomeLimitKb(FREE), lines: ['9 c', '10 a', '8 d', '12 b'] });
  assert.equal(count(engine.root), 0, 'the root is not where this move began');
  // (the spare has them and waits: not asked again)
  assert.equal(askFontHome(engine, FREE), false);
  assert.equal(count(engine.before), 1);
});

test('a reader in the root file itself, or a walk nobody named a place for, is no move', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.reader = { file: 'main.tex', offset: 0 };
  engine.blocks[1] = {};
  noteFontHome(engine, 0, 1);
  engine.blocks[1] = { galley: {} };
  assert.equal(engine.fontHome.moves, 1, 'another file than the chapter that was in front');
  assert.equal(engine.fontHome.start, 0);
  const plain = bookOf('one.tex', ['10 a']);
  plain.reader = null;
  noteFontHome(plain, 2);
  plain.reader = { file: 'two.tex', offset: 0, gone: true };
  noteFontHome(plain, 2, 3);
  assert.equal(plain.fontHome.moves, 0);
});

test('the walk that began in the spare tells what it had loaded; the next spare is asked again', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  assert.deepEqual(asked(engine.before).lines, ['9 c', '10 a', '12 b']);
  engine.comes('one.tex');
  assert.equal(engine.fontHome.sent.rode, true, 'the spare is this walk\'s');
  engine.laid(['7 e'], { spare: { pages: 3, fonts: 0, home: { lines: 3, fonts: 3, kb: 4000 } } });
  assert.equal(engine.fontHome.sent, null);
  // What is laid out again behind the chapter, from a state that holds
  // none, replaces that galley (it was heard when it came) and lists the
  // fonts the spare had: no word against them.
  engine.laid(['7 e\n10 a']);
  assert.equal(askFontHome(engine, FREE), true);
  assert.equal(engine.fontHome.used, 1);
  assert.deepEqual(engine.fontHome.last, { lines: 3, of: 3, fonts: 3, kb: 4000 });
  assert.equal(engine.fontHome.again, 0);
  assert.deepEqual(asked(engine.before).lines, ['7 e', '10 a', '9 c', '12 b']);
  assert.equal(count(engine.before), 2);
});

test('the same fonts in another order are not asked for again: the spare that has loaded them stays', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  engine.comes('one.tex');
  // (laid out in the spare's state: its blocks had one font more to load)
  engine.laid(['7 e'], { spare: { pages: 3, fonts: 0, home: { lines: 3, fonts: 3, kb: 4000 } } });
  assert.equal(askFontHome(engine, FREE), true);
  assert.deepEqual(asked(engine.before).lines, ['7 e', '9 c', '10 a', '12 b']);
  // What is laid out again behind the chapter, from a state that holds
  // none, lists the chapter's fonts in the order its own blocks come to
  // them. (Asked again, the checkpoint would let the spare go and have the
  // next one load them all once more.)
  engine.laid(['12 b\n7 e', '10 a']);
  assert.equal(askFontHome(engine, FREE), false);
  assert.equal(count(engine.before), 2);
  assert.deepEqual(engine.fontHome.lines, ['7 e', '9 c', '10 a', '12 b']);
  // (one font more is another list)
  engine.laid(['12 b\n7 e', '10 a\n8 d']);
  assert.equal(askFontHome(engine, FREE), true);
  assert.deepEqual(asked(engine.before).lines, ['12 b', '7 e', '10 a', '8 d', '9 c']);
});

test('a font the spare had loaded and a block loaded again is not asked for any more', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  engine.comes('one.tex');
  engine.laid(['12 b'], { spare: { pages: 0, fonts: 0, home: { lines: 3, fonts: 3, kb: 10 } } });
  // (TeX did not find "12 b" by its name: a block of the chapter loaded it again, and its job says so)
  noteFontHomeGalley(engine, { fontList: '12 b', fontAgain: '12 b' });
  askFontHome(engine, FREE);
  assert.equal(engine.fontHome.again, 1);
  assert.deepEqual(asked(engine.before).lines, ['9 c', '10 a']);
  engine.comes('two.tex');
  engine.laid(['12 b'], { spare: { pages: 0, fonts: 0, home: { lines: 2, fonts: 2, kb: 10 } } });
  askFontHome(engine, FREE);
  assert.deepEqual(asked(engine.before).lines, ['9 c', '10 a'], 'nor when a block lists it again');
  assert.equal(engine.fontHome.again, 1);
});

test('a font the spare stumbled on is left out; one it had not come to is asked for again', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b\n14 f']);
  engine.comes('two.tex');
  engine.laid([null]);
  askFontHome(engine, FREE);
  assert.deepEqual(asked(engine.before).lines, ['10 a', '12 b', '14 f']);
  engine.comes('one.tex');
  // (its job came while it was at the second line, and TeX had stumbled on that one)
  engine.laid(['14 f'], { spare: { pages: 0, fonts: 0, home: { lines: 2, fonts: 1, kb: 10, failed: 2 } } });
  askFontHome(engine, FREE);
  assert.deepEqual(asked(engine.before).lines, ['14 f', '10 a']);
});

test('nothing is asked while the chapter in front is laid out, drawn or typed in, or its paper compiled', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  for (const [key, busy, idle] of [['updating', true, false], ['keystrokePending', 1, 0], ['editPending', 1, 0], ['warming', true, false],
    ['opening', true, false], ['closed', true, false]]) {
    engine[key] = busy;
    assert.equal(askFontHome(engine, FREE), false, key);
    engine[key] = idle;
  }
  engine.blocks[3].galley = { tdomUnset: true };
  assert.equal(askFontHome(engine, FREE), false, 'a block of the chapter is still to be laid out');
  engine.blocks[3].galley = { fontList: '9 c' };
  engine.renderBusy.set(1, true);
  assert.equal(askFontHome(engine, FREE), false, 'a page is being drawn');
  engine.renderBusy.clear();
  engine.lastEditAt = Date.now();
  engine.fontHomeIdleMs = 60_000;
  assert.equal(askFontHome(engine, FREE), false, 'a key was typed a moment ago');
  engine.fontHomeIdleMs = 0;
  // (the spare takes a CPU for a second: not the compile's)
  engine.canonical.running = Promise.resolve();
  assert.equal(askFontHome(engine, FREE), false, 'its paper is being compiled');
  engine.canonical.running = null;
  engine.canonicalBodyWork = 1;
  assert.equal(askFontHome(engine, FREE), false, 'and taken in');
  engine.canonicalBodyWork = 0;
  engine.canonical.timer = {};
  assert.equal(askFontHome(engine, FREE), false, 'or is due');
  engine.canonical.timer = null;
  engine.canonical.ahead = { state: 'preamble' };
  assert.equal(askFontHome(engine, FREE), false, 'and has its preamble read ahead');
  engine.canonical.ahead = { state: 'gate' };
  assert.equal(count(engine.before), 0);
  // (it is laid out again behind, and pages are drawn ahead, for half a minute in a long chapter)
  engine.bgActive = true;
  assert.equal(askFontHome(engine, FREE), true, 'what else goes on behind the chapter does not hold it up');
  assert.equal(count(engine.before), 1);
});

test('a compile that outlasts the looks is waited for; a chapter that does not settle is left until its next update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // (a look that finds the chapter settled asks how much memory is free, and the checkpoint a turn later)
  const turns = async (n) => { for (let i = 0; i < n; i++) { t.mock.timers.tick(1); await turn(); } };
  const engine = bookOf('one.tex', ['10 a']);
  engine.fontHomeIdleMs = 1;
  engine.comes('two.tex');
  engine.laid(['9 c']);
  // (a compile on a hot machine: longer than the looks an update is given)
  engine.canonical.running = Promise.resolve();
  fontHomeLater(engine);
  await turns(120);
  assert.equal(count(engine.before), 0);
  engine.canonical.running = null;
  await turns(2);
  assert.equal(count(engine.before), 1, 'asked when the compile has ended');
  // (laid out without end: not looked at for ever)
  engine.comes('one.tex');
  engine.laid(['10 a']);
  engine.updating = true;
  fontHomeLater(engine);
  await turns(120);
  engine.updating = false;
  await turns(5);
  assert.equal(count(engine.before), 1, 'not asked: its looks are used up');
  assert.equal(engine.fontHome.timer, null);
  fontHomeLater(engine);
  await turns(2);
  assert.equal(count(engine.before), 2, 'the next update looks again');
  fontHomeStop(engine);
});

test('one checkpoint is asked at a time: the spare of the one asked before is let go', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  // (the root's lines further up changed with the next move: it began at the root)
  engine.comes('one.tex', 0);
  engine.laid(['10 a']);
  assert.equal(askFontHome(engine, FREE), true);
  assert.equal(asked(engine.root).tag, 1);
  assert.equal(engine.before.sent.at(-1), 'FONTS 3 0 0');
  // (a walk left another checkpoint where the one asked stood: that one ended with its spare)
  const next = peer();
  engine.checkpoints.set(0, engine.root).set(2, next);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  engine.root.sent.length = 0;
  assert.equal(askFontHome(engine, FREE), true);
  assert.equal(asked(next).tag, 3);
  assert.equal(engine.root.sent.at(-1), 'FONTS 1 0 0');
});

test('a block typed in where the move began took the spare: it is asked again', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  noteFontHome(engine, 2); // (a keystroke's walk from the same boundary)
  engine.blocks[2].galley = { spare: { pages: 1, fonts: 0, home: { lines: 2, fonts: 2, kb: 10 } } };
  noteFontHomeGalley(engine, engine.blocks[2].galley);
  assert.equal(askFontHome(engine, FREE), true);
  assert.equal(count(engine.before), 2);
  assert.equal(engine.fontHome.used, 1);
});

test('what is laid out again behind the chapter from the same boundary leaves the spare alone', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  noteFontHome(engine, 2); // (no place named: its first job is not a keystroke's)
  engine.blocks[2].galley = {};
  noteFontHomeGalley(engine, engine.blocks[2].galley);
  assert.equal(askFontHome(engine, FREE), false);
  assert.equal(count(engine.before), 1);
});

test('a move began where the spare stood and no galley told of it: the checkpoint is asked again', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  engine.comes('one.tex');
  engine.laid(['10 a']); // (its first job did not run in the spare, or its galley was dropped)
  assert.equal(askFontHome(engine, FREE), true, 'the daemon does nothing when its spare still stands with this list');
  assert.equal(count(engine.before), 2);
  assert.equal(engine.fontHome.used, 0);
});

test('opened as one chapter of a long book, the checkpoint the open began at is asked once it has settled', () => {
  const engine = bookOf('one.tex', ['10 a\n12 b'], true);
  assert.deepEqual(asked(engine.before), { tag: 3, limit: fontHomeLimitKb(FREE), lines: ['10 a', '12 b'] });
  assert.equal(engine.fontHome.moves, 0);
  // the first move begins in that spare
  engine.comes('two.tex');
  engine.laid(['9 c'], { spare: { pages: 2, fonts: 0, home: { lines: 2, fonts: 2, kb: 900 } } });
  assert.equal(askFontHome(engine, FREE), true);
  assert.equal(engine.fontHome.used, 1);
  assert.deepEqual(asked(engine.before).lines, ['9 c', '10 a', '12 b']);
});

test('another root begins with nothing', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  askFontHome(engine, FREE);
  engine.checkpoints.set(0, peer());
  assert.equal(askFontHome(engine, FREE), false);
  engine.comes('one.tex');
  assert.equal(engine.fontHome.moves, 0);
  assert.deepEqual(engine.fontHome.lines, []);
});

test('no share of memory, or an engine that names no fonts (Windows): nothing is asked', () => {
  const engine = bookOf('one.tex', ['10 a']);
  engine.comes('two.tex');
  engine.laid(['9 c']);
  process.env.TDOM_FONT_HOME_SHARE = '0';
  try {
    assert.equal(askFontHome(engine, FREE), false);
  } finally {
    delete process.env.TDOM_FONT_HOME_SHARE;
  }
  const windows = bookOf('one.tex', [null, null]);
  windows.comes('two.tex');
  windows.laid([null]);
  assert.equal(askFontHome(windows, FREE), false);
  assert.equal(count(windows.before), 0);
});
