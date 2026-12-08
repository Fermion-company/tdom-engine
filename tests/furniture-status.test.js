// tex64-internal #139: between a canonical generation landing and its
// binding (bindSettledFurniture, which waits for the engine to be idle), the
// status said done for a moment and then working again while the bands were
// checked. A generation the engine will bind is counted as pending furniture
// already (canonical-arrival.js bindingDue, engine-v3.js hfPending), and only
// such a one: a generation of another revision, another page count, a layout
// whose header map has not landed, or one already bound for this layout is
// not, so the status never waits for a binding nobody will make.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { texReady } from './helpers/paper-compare.js';
import { bindingDue, furnitureLanded, geometryKey, printReading, readEarlierPaper, startProved } from '../engine/checkpoint/canonical-arrival.js';
import { rootKey } from '../engine/checkpoint/header-scheduler.js';

function engineWith(overrides = {}) {
  const pages = [{ number: 1, draw: [] }, { number: 2, draw: [] }];
  const engine = {
    opening: null, mode: 'structured', previewPolicy: 'structured', tateExact: false,
    srcRev: 7, pages, file: 'main.tex', rootBoots: 1, preDigest: 'p',
    currentSpecs: { pages, sig: 'layout' },
    hfSig: 'layout',
    canonical: {
      info: () => ({ id: 3, rev: 7, pageCount: 2 }),
      sourceMatches: () => true,
    },
    getSource: () => 'source',
    ...overrides,
  };
  engine.hfIdentity ??= { sig: 'layout', root: rootKey(engine) };
  return engine;
}

test('a generation of this source and layout that is not bound yet is due', () => {
  assert.equal(bindingDue(engineWith()), true);
});

test('nothing is due where no binding will be made', () => {
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 6, pageCount: 2 }), sourceMatches: () => true } })), false,
    'another revision');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 3 }), sourceMatches: () => true } })), false,
    'another page count');
  assert.equal(bindingDue(engineWith({ hfSig: 'older' })), false, 'the header map of this layout has not landed');
  assert.equal(bindingDue(engineWith({ opening: { rev: 7 } })), false, 'the opening');
  assert.equal(bindingDue(engineWith({ previewPolicy: 'canonical' })), false, 'no resident paper');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 2 }), sourceMatches: () => false } })), false,
    'its inputs are not the ones the engine holds');
  assert.equal(bindingDue(engineWith({ canonical: { info: () => ({ id: 3, rev: 7, pageCount: 2, error: 'failed' }), sourceMatches: () => true } })), false,
    'a failed compile');
});

test('a generation bound for this layout is not due again', async () => {
  const { layoutBreaks } = await import('../engine/checkpoint/canonical-arrival.js');
  const engine = engineWith();
  const bound = (sig, root) => new Map([[3, { gen: { layoutSig: sig, root, breaks: layoutBreaks(engine.pages) }, checking: false }]]);
  engine.hfBindings = bound('layout', rootKey(engine));
  assert.equal(bindingDue(engine), false);
  engine.hfBindings = bound('another layout', rootKey(engine));
  assert.equal(bindingDue(engine), true, 'bound for another layout: it binds again');
});

// tex64-internal #139, F8: the runs job read against the paper. A generation
// bound over a layout takes the runs of that layout (the header map of any
// source of it) and the words of its own pages' two bands; a template all of
// whose pages printed the paper, head and foot, is proved, and only then do
// its leading sheets stand on the body's start (page-metadata.js pageSpecs).
const paperGeo = { paperwidth: 612, paperheight: 792, topmargin: 0, headheight: 12, headsep: 25, textheight: 550, footskip: 30,
  oddsidemargin: 0, evensidemargin: 0, textwidth: 468 };
// (head baseline 84, foot baseline 689; the bands are [0, 109] and [659, 792])
const line = (...parts) => [{ k: 'box', h: 8, d: 2, runs: parts.map(([t, x]) => ({ t, x, f: 'F1' })) }];
const word = (text, left, baseline) => ({ text, left, right: left + 6 * text.length, top: baseline - 9, bottom: baseline + 3 });
const sheet = (head, folio) => ({
  entry: { h: line(...head.map((t, i) => [t, 40 * i])), f: line(['Sheet ', 200], [folio, 230]) },
  words: [...head.map((t, i) => word(t.trim(), 72 + 40 * i, 84)), word('Sheet', 272, 689), word(folio, 302, 689),
    word('body', 72, 300)],
});

/** An engine holding one generation bound over layout `L` at revision 7, its
 * sheets' entries as the header map of revision `mapRev` has them and their
 * paper's words; `tpls[i]`: sheet i+1's template. */
function boundEngine(sheets, tpls, { mapRev = 7, id = 3 } = {}) {
  const engine = { file: 'main.tex', rootBoots: 1, preDigest: 'p', geometry: paperGeo, fonts: new Map(), updating: false,
    closed: false, repaints: 0 };
  engine.canonical = { pageTextBoxes: async () => sheets.map((s) => s.paper ?? s.words) };
  const gen = { id, rev: 7, root: rootKey(engine), layoutSig: 'L', filled: false };
  const binding = { gen, pages: new Map(), repaint: () => { engine.repaints++; } };
  sheets.forEach((s, i) => binding.pages.set(i + 1, { gen, n: i + 1, geometry: geometryKey(paperGeo), spec: { tpl: tpls[i] } }));
  engine.hfBindings = new Map([[id, binding]]);
  const map = new Map(sheets.map((s, i) => [i + 1, s.entry]));
  const land = () => furnitureLanded(engine, null, { map, identity: { sig: 'L', rev: mapRev, root: rootKey(engine) } });
  return { engine, binding, land };
}
const settled = async (engine, id = 3) => {
  for (let i = 0; i < 50 && engine.hfPrint?.id !== id; i++) await new Promise((resolve) => setImmediate(resolve));
  return printReading(engine);
};

test('a template whose runs printed the paper on every sheet is proved', async () => {
  const { engine, land } = boundEngine([sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2'), sheet(['Alpha lesson'], '3')], ['odd', 'even', 'odd']);
  assert.equal(printReading(engine), null, 'nothing is read before a header map of the layout lands');
  land();
  const print = await settled(engine);
  assert.deepEqual([...print.pages.values()].map((v) => [v.h, v.f]), [[true, true], [true, true], [true, true]]);
  assert.equal(startProved(print, 'odd'), true);
  assert.equal(startProved(print, 'even'), true);
  assert.equal(startProved(print, 'another'), false, 'a template the reading has no sheet of');
  assert.equal(engine.repaints, 1, 'the sheets are built again with what was proved');
});

test('the runs of a later source of the same layout are read against the paper', async () => {
  // (a key typed before the opening's header map landed: the map that lands is revision 8's)
  const { engine, land } = boundEngine([sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2')], ['odd', 'even'], { mapRev: 8 });
  land();
  assert.equal(startProved(await settled(engine), 'odd'), true);
});

test('a template is not proved where a sheet\'s runs print other letters than its paper', async () => {
  const spring = sheet(['Draft'], '1');
  spring.paper = [word('Spring', 72, 84), word('Sheet', 272, 689), word('1', 302, 689)];
  const { engine, land } = boundEngine([spring, sheet(['Draft'], '2'), sheet(['Draft'], '3')], ['odd', 'even', 'odd']);
  land();
  const print = await settled(engine);
  assert.equal(print.pages.get(1).h, false, '"Draft" where the paper prints "Spring"');
  assert.equal(print.pages.get(1).f, true);
  assert.equal(startProved(print, 'odd'), false, 'sheet 3 is of the template sheet 1 failed in');
  assert.equal(startProved(print, 'even'), true);
});

test('a folio the paper numbers otherwise is not proved', async () => {
  const sheets = [sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2')];
  sheets[0].paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('Sheet', 272, 689), word('7', 302, 689)];
  sheets[1].paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('Sheet', 272, 689), word('8', 302, 689)];
  const { engine, land } = boundEngine(sheets, ['odd', 'even']);
  land();
  const print = await settled(engine);
  assert.deepEqual([print.pages.get(1).f, print.pages.get(2).f], [false, false]);
  assert.equal(startProved(print, 'odd'), false);
});

test('what cannot be read as text proves nothing', async () => {
  // the same letters in another order ("iv" for "vi"), a glyph without a
  // name, a slot that holds art, a sheet without an entry
  const order = sheet(['Alpha lesson'], 'iv');
  order.paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('Sheet', 272, 689), word('vi', 302, 689)];
  const unnamed = sheet(['Alpha \u{F0041}'], '2');
  const art = sheet(['Alpha lesson'], '3');
  art.entry.hg = 1;
  const none = sheet(['Alpha lesson'], '4');
  none.entry = undefined;
  const { engine, land } = boundEngine([order, unnamed, art, none], ['a', 'b', 'c', 'd']);
  land();
  const print = await settled(engine);
  assert.deepEqual([print.pages.get(1).f, print.pages.get(2).h, print.pages.get(3).h, print.pages.get(4).h], [null, null, null, null]);
  for (const tpl of ['a', 'b', 'c', 'd']) assert.equal(startProved(print, tpl), false, tpl);
});

test('a band that holds the runs\' letters and more is not read as other letters', async () => {
  // (a stamp every page carries in its head margin, a box the runs leave out)
  const stamped = sheet(['Alpha lesson'], '1');
  stamped.paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('CONFIDENTIAL', 300, 40), word('Sheet', 272, 689), word('1', 302, 689)];
  const other = sheet(['Draft'], '2');
  other.paper = [word('Spring', 72, 84), word('CONFIDENTIAL', 300, 40), word('Sheet', 272, 689), word('2', 302, 689)];
  const { engine, land } = boundEngine([stamped, other], ['odd', 'even']);
  land();
  const print = await settled(engine);
  assert.equal(print.pages.get(1).h, null, 'the runs\' letters are all on the paper: unproved, not known to differ');
  assert.equal(print.pages.get(2).h, false, '"Draft" prints letters "Spring CONFIDENTIAL" does not hold');
  assert.equal(startProved(print, 'odd'), false);
});

test('the reading says whether the paper\'s foot holds the folio the page would draw without its entry', async () => {
  const sheets = [sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2')];
  sheets[1].paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('Sheet', 272, 689), word('viii', 302, 689)];
  const { engine, binding, land } = boundEngine(sheets, ['odd', 'even']);
  binding.pages.get(1).spec = { tpl: 'odd', folio: 1, fmt: 'arabic' };
  binding.pages.get(2).spec = { tpl: 'even', folio: 2, fmt: 'arabic' };
  land();
  const print = await settled(engine);
  assert.deepEqual([print.pages.get(1).folio, print.pages.get(1).folioOnPaper], ['1', true]);
  assert.deepEqual([print.pages.get(2).folio, print.pages.get(2).folioOnPaper], ['2', false], '"2" under "Sheet viii"');
});

test('a head of several lines is read line by line, each from the left', async () => {
  const two = sheet(['Alpha lesson'], '1');
  // (the runs: the right part first, then a second line; the paper's words in pdftotext's own order)
  two.entry.h = [{ k: 'box', h: 8, d: 2, runs: [{ t: 'Field notes', x: 300, f: 'F1' }, { t: 'Alpha', x: 0, f: 'F1' }] },
    { k: 'box', h: 10, d: 2, runs: [{ t: 'Second line', x: 0, f: 'F1' }] }];
  two.paper = [word('Second', 72, 96), word('line', 112, 96), word('Field', 372, 84), word('notes', 408, 84), word('Alpha', 72, 84),
    word('Sheet', 272, 689), word('1', 302, 689)];
  const { engine, land } = boundEngine([two], ['odd']);
  land();
  assert.equal(startProved(await settled(engine), 'odd'), true);
});

test('a reading stands for the root and geometry it was made with, and the latest binding\'s stands', async () => {
  const { engine, binding, land } = boundEngine([sheet(['Alpha lesson'], '1')], ['odd']);
  land();
  assert.equal(startProved(await settled(engine), 'odd'), true);
  engine.preDigest = 'q';
  assert.equal(printReading(engine), null, 'another preamble');
  engine.preDigest = 'p';
  engine.geometry = { ...paperGeo, textheight: 500 };
  assert.equal(printReading(engine), null, 'another geometry');
  engine.geometry = paperGeo;
  // (a later generation bound over the same layout: its paper prints another head)
  const gen = { id: 4, rev: 7, root: binding.gen.root, layoutSig: 'L', filled: false };
  const later = { gen, pages: new Map([[1, { ...binding.pages.get(1), gen }]]), repaint: binding.repaint };
  engine.hfBindings.set(4, later);
  engine.canonical.pageTextBoxes = async () => [[word('Beta', 72, 84), word('Sheet', 272, 689), word('1', 302, 689)]];
  land();
  const print = await settled(engine, 4);
  assert.equal(print.id, 4);
  assert.equal(startProved(print, 'odd'), false);
});

// F8 for the paper of an earlier revision (readEarlierPaper): a document
// typed in before its first canonical lands has that generation for a
// revision it has passed, and nothing binds to it.
/** An engine at revision 5 whose latest generation (id 3) is of revision
 * `paperRev`; the revisions after `paperAfter` are of its document, preamble
 * and root; the header map is of the layout it has now. `engine.reads`: the
 * times the paper's text was asked for. */
function passedEngine(sheets, tpls, { paperRev = 2, paperAfter = 1 } = {}) {
  const engine = { file: 'main.tex', rootBoots: 1, preDigest: 'p', geometry: paperGeo, fonts: new Map(), updating: false,
    closed: false, opening: null, mode: 'structured', previewPolicy: 'structured', srcRev: 5, hfPaperAfter: paperAfter,
    repaints: 0, reads: 0 };
  engine.pages = sheets.map((_, i) => ({ number: i + 1 }));
  engine.canonical = {
    inputEpoch: 4,
    info: () => ({ id: 3, rev: paperRev, pageCount: sheets.length, papers: sheets.map(() => ({ w: 612, h: 792 })) }),
    generationCertificate: () => ({ inputEpoch: 4 }),
    pageTextBoxes: async () => {
      engine.reads++;
      return sheets.map((s) => s.paper ?? s.words);
    },
  };
  engine.currentSpecs = { pages: engine.pages, sig: 'L', specs: tpls.map((tpl, i) => ({ tpl, folio: i + 1, fmt: 'arabic' })) };
  engine.hf = new Map(sheets.map((s, i) => [i + 1, s.entry]));
  engine.hfSig = 'L';
  engine.hfIdentity = { sig: 'L', rev: 5, root: rootKey(engine) };
  return engine;
}
const repaint = (engine) => () => { engine.repaints++; };
/** The earlier paper has been read, or was not to be. */
const earlierRead = async (engine) => {
  readEarlierPaper(engine, repaint(engine));
  for (let i = 0; i < 50 && engine.hfEarlier && !engine.hfEarlier.done; i++) await new Promise((resolve) => setImmediate(resolve));
  return printReading(engine);
};
const otherTitle = () => {
  // (the title typed since: the runs print "Beta lesson" where that paper has "Alpha lesson")
  const typed = sheet(['Beta lesson'], '1');
  typed.paper = [word('Alpha', 72, 84), word('lesson', 112, 84), word('Sheet', 272, 689), word('9', 302, 689)];
  return typed;
};

test('the paper of a revision the typing has passed proves the templates the runs print it in', async () => {
  const engine = passedEngine([sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2'), sheet(['Alpha lesson'], '3')], ['odd', 'even', 'odd']);
  const print = await earlierRead(engine);
  assert.equal(print.earlier, true);
  assert.equal(startProved(print, 'odd'), true);
  assert.equal(startProved(print, 'even'), true);
  assert.equal(engine.repaints, 1, 'the sheets are built again with what was proved');
});

test('an earlier paper says nothing of the sheets whose runs differ from it', async () => {
  const engine = passedEngine([otherTitle(), sheet(['Alpha lesson'], '2')], ['odd', 'even']);
  const print = await earlierRead(engine);
  assert.deepEqual([print.pages.get(1).h, print.pages.get(1).f], [null, null], 'not known to differ: the letters may be the typing\'s');
  assert.equal(print.pages.get(1).folioOnPaper, undefined, 'nor is the folio read against it');
  assert.equal(startProved(print, 'odd'), false);
  assert.equal(startProved(print, 'even'), true);
});

test('an earlier paper that proves no template leaves no reading, and is read once', async () => {
  const engine = passedEngine([otherTitle(), otherTitle()], ['odd', 'even']);
  assert.equal(await earlierRead(engine), null);
  assert.deepEqual([engine.reads, engine.hfEarlier.done, engine.repaints], [1, true, 0]);
  assert.equal(await earlierRead(engine), null);
  assert.equal(engine.reads, 1, 'the generation is not read again');
});

test('an earlier paper is read only where it is of the document, inputs, paper size and page count the layout has', async () => {
  const sheets = () => [sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2')];
  const unread = async (engine, why) => {
    assert.equal(await earlierRead(engine), engine.hfPrint ?? null, why);
    assert.equal(engine.reads, 0, why);
  };
  await unread(passedEngine(sheets(), ['odd', 'even'], { paperRev: 2, paperAfter: 2 }), 'of a revision before the preamble or root the engine has');
  await unread(passedEngine(sheets(), ['odd', 'even'], { paperRev: 5 }), 'the engine\'s own revision binds');
  const longer = passedEngine(sheets(), ['odd', 'even']);
  const info = longer.canonical.info();
  longer.canonical.info = () => ({ ...info, pageCount: 3, papers: [...info.papers, info.papers[0]] });
  await unread(longer, 'another page count');
  const landscape = passedEngine(sheets(), ['odd', 'even']);
  landscape.canonical.info = () => ({ ...info, papers: info.papers.map(() => ({ w: 792, h: 612 })) });
  await unread(landscape, 'another paper size');
  const inputs = passedEngine(sheets(), ['odd', 'even']);
  inputs.canonical.inputEpoch = 5;
  await unread(inputs, 'a project input changed since it was compiled');
  const opening = passedEngine(sheets(), ['odd', 'even']);
  opening.opening = { rev: 2 };
  await unread(opening, 'the opening is not over');
  const stale = passedEngine(sheets(), ['odd', 'even']);
  stale.hfSig = 'K';
  await unread(stale, 'the header map is of another layout');
  const bound = passedEngine(sheets(), ['odd', 'even']);
  bound.hfBindings = new Map([[3, {}]]);
  await unread(bound, 'a bound generation is read by its binding');
  const standing = passedEngine(sheets(), ['odd', 'even']);
  standing.hfPrint = { order: 1, id: 2, root: rootKey(standing), geometry: geometryKey(paperGeo), pages: new Map(), templates: new Map() };
  await unread(standing, 'a reading stands');
});

test('an earlier paper read for another document is not kept', async () => {
  const engine = passedEngine([sheet(['Alpha lesson'], '1'), sheet(['Alpha lesson'], '2')], ['odd', 'even']);
  readEarlierPaper(engine, repaint(engine));
  // (the document is opened again before the paper's text comes back: releaseFurniture)
  engine.hfEarlier = null;
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(engine.hfPrint ?? null, null);
  assert.equal(engine.repaints, 0);
});

// tex64-internal #139: a head or foot band is drawn only while the check of
// the current source proves it (canonical-arrival.js bandShown), as in
// ca21f57. A band the sheet had shown was kept after its check failed while
// text was typed (engine-v3.js #bandStays, removed in Astra audit 5): each of
// audits 1–5 found an edit for which it kept a head of the source before it
// (a title an argument stores, an lrbox, a later sheet's \nameref, an active
// `*`, the first word an \everypar hook reads, a \pageref the typed text
// moved).
const lorem = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i + 1} The quick brown fox jumps over the lazy dog and keeps running through the long field.`).join(' ');

/** Opens `text` and waits until the exact paper of this source has landed
 * and the head band of sheet 1 is shown (on a loaded machine the opening
 * and its exact compile can take minutes: wait for them, not for a fixed
 * time). */
async function openWithHead(t, text) {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-stays-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(text);
  await drain(engine, 600_000);
  const head = () => !!engine.getDisplayLists()[0]?.commands.some((c) => c.op === 'chunk' && c.chunk === '__hf-1-h');
  const until = Date.now() + 600_000;
  while ((engine.opening || engine.hfPending || engine.canonical.info()?.rev !== engine.srcRev || !head()) && Date.now() < until) await sleep(200);
  assert.ok(head(), 'the head of sheet 1 is shown from the exact page before the typing');
  return { engine, head, root };
}

/** The exact paper of the source the engine holds has landed and what it
 * does to the heads and feet is done. */
async function exactPaper(engine, timeout = 300_000) {
  const until = Date.now() + timeout;
  for (let quiet = 0; Date.now() < until; await sleep(200)) {
    const info = engine.canonical.info();
    quiet = !engine.opening && !engine.hfPending && !info?.inFlight && info?.rev === engine.srcRev ? quiet + 1 : 0;
    if (quiet >= 4) return info;
  }
  return assert.fail('the exact paper of the source did not land');
}

/** The runs job has been read against the exact paper the engine holds
 * (canonical-arrival.js F8). */
async function paperRead(engine, timeout = 60_000) {
  const until = Date.now() + timeout;
  const id = () => engine.canonical.info()?.id;
  while (engine.hfPrint?.id !== id() && Date.now() < until) await sleep(100);
  assert.equal(engine.hfPrint?.id, id(), 'the runs job was read against the exact paper');
  return engine.hfPrint;
}

/** The generation each band drawn on sheet `n` was cut from, by slot. */
const bandsOn = (engine, n) => Object.fromEntries((engine.getDisplayLists()[n - 1]?.commands ?? [])
  .filter((c) => c.op === 'chunk' && /^__hf-\d+-[hf]$/.test(c.chunk)).map((c) => [c.hfSlot, c.hfGeneration]));

/** The resident's own runs of slot `which` on sheet `n` (drawn where no
 * band of an exact page is), and the text they print. */
const runsOn = (engine, n, which) => (engine.getDisplayLists()[n - 1]?.commands ?? [])
  .filter((c) => c.src === '_hf' && c.op !== 'chunk' && c.hfSlot === which);
const printed = (engine, n, which = 'h') => runsOn(engine, n, which).map((c) => c.text ?? '').join('').normalize('NFKC');
/** The sheets that draw no head or no foot, by either means. */
const bare = (engine) => engine.pages.map((page) => page.number).filter((n) => {
  const bands = bandsOn(engine, n);
  return !(bands.h != null || runsOn(engine, n, 'h').length) || !(bands.f != null || runsOn(engine, n, 'f').length);
});

/** Waits until both bands of sheet `n` are cut from generation `id`. */
async function bandsFrom(engine, n, id, timeout = 120_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const bands = bandsOn(engine, n);
    if (bands.h === id && bands.f === id) return true;
    await sleep(200);
  }
  return false;
}

/** A Build of the engine's source as the app runs it (lualatex, job name
 * `main`, in a folder of its own), taken by the engine as its exact paper
 * (server.js /canonical/build-import). */
async function importBuild(engine, root) {
  const dir = path.join(root, 'build');
  mkdirSync(dir, { recursive: true });
  const source = engine.getSource();
  const rev = engine.srcRev;
  const main = path.join(dir, 'main.tex');
  writeFileSync(main, source);
  const lease = engine.canonical.acquireBuildLease('build:1', 120_000);
  assert.ok(lease.acquired, 'the Build holds the lease');
  try {
    for (let pass = 0; pass < 2; pass++) {
      await promisify(execFile)('lualatex', ['-interaction=nonstopmode', '-halt-on-error', '-synctex=1', 'main.tex'], { cwd: dir });
    }
    const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const pdf = path.join(dir, 'main.pdf');
    const synctex = path.join(dir, 'main.synctex.gz');
    const prepared = await engine.canonical.prepareBuildGeneration({
      requestId: 'build:1', token: lease.token, source, rev,
      pdf, pdfHash: hash(pdf), synctex, synctexHash: hash(synctex),
      syncInputMap: [{ logicalPath: path.join(engine.canonical.workDir, 'canon.tex'), recordedPath: main }],
      seedFiles: { aux: readFileSync(path.join(dir, 'main.aux'), 'utf8') },
    });
    engine.canonical.schedule(source, rev);
    return await engine.canonical.commitBuildGeneration(prepared, source, rev);
  } finally {
    engine.canonical.releaseBuildLease('build:1', lease.token);
  }
}

// What typing in the running text does to a head with a rule. The band a
// sheet's exact page drew goes with the first key, as in ca21f57 (a band
// kept through the keys showed the head of the source before them in every
// rule tried, Astra audits 1 to 5). The resident's own head and foot are
// drawn in its place: the sheet is never without them.
const ruled = (head = '') => String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0.4pt}
\renewcommand{\sectionmark}[1]{\markboth{#1}{#1}}
\fancyhead[L]{\leftmark}
${head}\fancyfoot[C]{Sheet \thepage}
\begin{document}
\section{Alpha lesson}
${lorem('a', 30)}

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)}

${lorem('d', 40)}
\end{document}
`;

/** The reproduction of #139: the same head and foot over two sections, six
 * sheets. A Build of it taken as the exact paper puts its own bands on the
 * sheets. */
const lessons = (head = '') => ruled(head).replace('\\end{document}', String.raw`\section{Beta lesson}
${lorem('e', 30)} ${lorem('f', 30)}

${lorem('g', 40)}
\end{document}`);

/** Types `keys` letters after TYPEHERE. `missing`: the keys after which sheet
 * 1 had no band; `unfurnished`: those after which a sheet drew no head or no
 * foot at all. */
async function typeAtMark(engine, head, keys = 12) {
  const missing = [];
  const unfurnished = [];
  let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  for (let k = 0; k < keys; k++) {
    await engine.edit(at, at, 'x');
    at++;
    if (!head()) missing.push(`TYPEHERE+${k + 1}`);
    if (bare(engine).length) unfurnished.push(`TYPEHERE+${k + 1}: sheet ${bare(engine).join(', ')}`);
    await sleep(150);
  }
  return { missing, unfurnished };
}

// tex64-internal #139: after the first key the sheets had no head and no foot
// (the reproduction: fancyhdr, three sheets; no key of the 12 had them, nor
// had the sheet 180 s after the exact paper of the typed source, here and on
// ca21f57 alike). The sheets before the first block that ends on a later one
// had no furniture state to their left, so their own runs counted as not
// established (page-metadata.js pageSpecs): only the band could draw them.
// They stand on the body's start once the runs job has printed the paper on
// every sheet of their template (canonical-arrival.js F8).
test('a head with a rule stays on every sheet at every key typed in the running text', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, ruled());
  const print = await paperRead(engine);
  assert.deepEqual([...print.pages.values()].map((v) => [v.h, v.f]), [[true, true], [true, true], [true, true]],
    'the runs job prints each sheet\'s head and foot as the paper has them');
  const { missing, unfurnished } = await typeAtMark(engine, head);
  assert.equal(missing[0], 'TYPEHERE+1', 'the band of the source before the key goes with the first key');
  assert.deepEqual(unfurnished, [], 'every sheet draws a head and a foot after every key');
  assert.equal(printed(engine, 1), 'Alphalesson');
  assert.equal(printed(engine, 1, 'f'), 'Sheet1');
  assert.ok(runsOn(engine, 1, 'h').some((c) => c.op === 'rule'), 'the head\'s rule is drawn');
});

// tex64-internal #139, its title: a document typed in from the moment it
// opens. Its first canonical lands for the revision before the first key, so
// nothing binds to it, and the next one starts when the typing pauses: no
// sheet had a head until then, however long the typing went on. The runs are
// read against that first paper (canonical-arrival.js readEarlierPaper).
async function typedFromOpening(t, text, done, keys = 150) {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-opening-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  // (as the server opens a project: the first canonical starts beside the boot walk)
  await engine.open(text, 'main.tex', { firstPaper: true });
  let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  for (let k = 0; k < keys; k++) {
    await engine.edit(at, at, 'x');
    at++;
    if (done(engine, k + 1)) return { engine, keys: k + 1 };
    await sleep(150);
  }
  return { engine, keys: null };
}

test('a document typed in from its opening draws its heads and feet while the typing goes on', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, keys } = await typedFromOpening(t, lessons(), (e) => e.hfPrint?.earlier && !bare(e).length);
  assert.ok(keys !== null, 'every sheet draws a head and a foot before the typing pauses');
  t.diagnostic(`every sheet had its head and foot at key ${keys}`);
  assert.ok(engine.canonical.info().rev < engine.srcRev, 'the only exact paper is of a revision the typing has passed');
  assert.equal(printed(engine, 1), 'Alphalesson');
  assert.equal(printed(engine, 1, 'f'), 'Sheet1');
  assert.equal(printed(engine, engine.pages.length), 'Betalesson');
  // (the paper of the typed source, bound, is read in its place)
  await exactPaper(engine);
  const print = await paperRead(engine);
  assert.equal(print.earlier, undefined);
  assert.deepEqual(bare(engine), []);
});

test('typed in from its opening, a document whose runs do not print its paper draws none of them on its leading sheets', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  // (the folio set before the body begins: the paper numbers its sheets from 7)
  let seen = 0;
  const wrong = [];
  const { engine } = await typedFromOpening(t, ruled('\\setcounter{page}{7}\n'), (e, k) => {
    for (const { number: n } of e.pages.slice(0, -1)) {
      const drawn = printed(e, n, 'f');
      if (/^Sheet[123]$/.test(drawn)) wrong.push(`key ${k}, sheet ${n}: "${drawn}"`);
    }
    // (twelve keys after that paper has been read)
    if (e.hfEarlier?.done) seen++;
    return seen >= 12;
  });
  assert.equal(engine.hfEarlier?.done, true, 'the first paper was read while the typing went on');
  assert.ok(engine.canonical.info().rev < engine.srcRev, 'and no paper of a later revision has landed');
  assert.equal(printReading(engine), null, 'it proved no template');
  assert.deepEqual(wrong, []);
});

// (audit of #139) Where the runs job cannot stand in the page's place, its
// runs do not print the paper: "Sheet 1" for a folio set before the body
// begins, the head without the box it only uses, \jobname as the resident
// has it, the head macro as it is outside the group a page break falls in.
// The leading sheets, which have no observation of their own, then stay as
// uncertain as before; they never draw those runs. Where the runs print a
// letter the paper does not hold (`known`: all but the box, whose letters
// the paper holds too), no sheet draws them, nor a provisional folio the
// paper's foot does not hold.
const firstGroup = String.raw`\documentclass{article}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\newcommand{\editionname}{Draft}
\fancyhead[L]{\editionname}
\fancyfoot[C]{Sheet \thepage}
\begin{document}
{\def\editionname{Spring} ${lorem('g', 60)}\par}

${lorem('b', 20)} TYPEHERE ${lorem('c', 10)}

${lorem('d', 40)}
\end{document}
`;
const folioOn = (engine, n) => (engine.getDisplayLists()[n - 1]?.commands ?? []).filter((c) => c.op === 'folio').map((c) => c.text).join(',');
const unprintable = [
  ['a folio set before the body begins', ruled('\\setcounter{page}{7}\n'), 'f', (text, n, folio) => /^Sheet[123]$/.test(text) || /^[123]$/.test(folio), true],
  ['a box the head only uses', ruled('\\newsavebox{\\headbox}\n\\fancyhead[R]{Report \\usebox{\\headbox}}\n')
    .replace('\\section{Alpha lesson}', '\\sbox{\\headbox}{BOXTEXT}\n\\section{Alpha lesson}'), 'h',
  (text) => text.includes('Report') && !text.includes('BOXTEXT'), false],
  ['\\jobname', ruled('\\fancyhead[R]{File \\jobname}\n'), 'h', (text) => text.includes('File') && !text.includes('canon'), true],
  ['a head macro redefined inside a group a page break falls in', firstGroup, 'h', (text, n) => n === 1 && text.includes('Draft'), true],
];
for (const [name, text, which, wrong, known] of unprintable) {
  test(`no sheet draws runs known not to be the paper's: ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine } = await openWithHead(t, text);
    const print = await paperRead(engine);
    assert.ok([...print.pages.values()].some((v) => (known ? v[which] === false : v[which] !== true)), 'the runs job does not print the paper');
    const check = (when) => {
      for (const { number: n } of known ? engine.pages : engine.pages.slice(0, -1)) {
        const drawn = printed(engine, n, which);
        const folio = folioOn(engine, n);
        t.diagnostic(`${when}: sheet ${n} "${drawn}"${folio ? ` folio ${folio}` : ''}`);
        assert.ok(!wrong(drawn, n, folio), `${when}, sheet ${n} draws "${drawn}"${folio ? ` and the folio ${folio}` : ''}`);
      }
    };
    let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
    await engine.edit(at, at, 'x');
    at++;
    check('with the key');
    await sleep(1200);
    check('with the runs of the typed source');
    await exactPaper(engine);
    await paperRead(engine);
    await engine.edit(at, at, 'y');
    check('with a key after the exact paper of the typed source');
    await sleep(1200);
    check('with its runs');
  });
}

// A sheet with an observation of its own drew the runs whatever they
// printed: the head macro as it is outside the group, on the sheet the group
// begins after a \newpage ("Draft" where the paper prints "Spring"), at
// every key. Read against the paper, that sheet's head draws nothing; the
// other sheets keep theirs.
const laterGroup = firstGroup.replace('{\\def\\editionname{Spring}', `${lorem('z', 12)}\n\n\\newpage\n\n{\\def\\editionname{Spring}`);
test('a sheet whose runs printed other letters than its paper draws no runs there', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { CheckpointEngine } = await import('../engine/checkpoint/engine-v3.js');
  const { drain } = await import('../tools/harness.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-hf-known-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(laterGroup);
  await drain(engine, 600_000);
  await exactPaper(engine);
  const print = await paperRead(engine);
  assert.equal(print.pages.get(2).h, false, 'sheet 2: the runs print "Draft", the paper "Spring"');
  let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  for (const ch of 'xy') {
    await engine.edit(at, at, ch);
    at++;
    assert.equal(printed(engine, 2), '', `after "${ch}", sheet 2 draws no head of its own`);
    assert.equal(printed(engine, 2, 'f'), 'Sheet2', 'its foot is the paper\'s and stays');
    assert.equal(printed(engine, 1), 'Draft', 'sheet 1 keeps its head');
    assert.equal(printed(engine, 3), 'Draft', 'sheet 3 keeps its head');
    await sleep(1200);
    assert.equal(printed(engine, 2), '', 'nor with the runs of the typed source');
  }
});

// What was proved is the root's: a folio set in the preamble after the
// reading makes "Sheet 1" the wrong foot, and the leading sheets stop drawing
// it with the edit, before any paper of the new preamble has been read.
test('the leading sheets stop drawing their runs when the preamble changes', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine } = await openWithHead(t, ruled());
  await paperRead(engine);
  let at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  await engine.edit(at, at, 'x');
  assert.equal(printed(engine, 1, 'f'), 'Sheet1', 'proved, the leading sheet draws its foot');
  const pre = engine.getSource().indexOf('\\fancyfoot[C]');
  let sheets = () => engine.pages.slice(0, -1);
  const check = (when) => {
    for (const { number: n } of sheets()) {
      const drawn = printed(engine, n, 'f');
      t.diagnostic(`${when}: sheet ${n} "${drawn}"`);
      assert.ok(!/^Sheet[123]$/.test(drawn), `${when}, sheet ${n} draws "${drawn}"`);
    }
  };
  await engine.edit(pre, pre, '\\setcounter{page}{7}\n');
  check('with the preamble edit');
  await exactPaper(engine);
  const print = await paperRead(engine);
  assert.ok([...print.pages.values()].every((v) => v.f === false), 'the paper numbers its sheets from 7');
  // (read against that paper, the last sheet's own "Sheet 3" is known not to be it)
  sheets = () => engine.pages;
  check('with the exact paper of the new preamble');
  at = engine.getSource().indexOf('TYPEHERE') + 'TYPEHERE'.length;
  await engine.edit(at, at, 'y');
  check('with a key in the running text');
  await sleep(1200);
  check('with its runs');
});

// A Japanese class: the head and foot are read as the same letters on both
// sides (luatexja's glyphs carry their own names), so the leading sheets draw
// them at every key.
const japaneseReady = texReady && spawnSync('kpsewhich', ['ltjsarticle.cls']).status === 0;
const japanese = String.raw`\documentclass{ltjsarticle}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyhead[L]{数学演習 第3回}
\fancyfoot[C]{― \thepage ―}
\begin{document}
\section{極限と連続}
${Array.from({ length: 70 }, (_, i) => `これは${i + 1}番目の文で、関数の極限について長めに述べて行を埋めます。`).join('')} TYPEHERE ${Array.from({ length: 70 }, (_, i) => `続きの${i + 1}番目の文で、連続性について長めに述べて行を埋めます。`).join('')}

${Array.from({ length: 90 }, (_, i) => `最後の段落の${i + 1}番目の文で、微分について述べます。`).join('')}
\end{document}
`;
test('a Japanese head and foot stay on every sheet at every key', { skip: !japaneseReady && 'lualatex with ltjsarticle not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, japanese);
  const print = await paperRead(engine);
  assert.ok([...print.pages.values()].every((v) => v.h === true && v.f === true), 'the runs job prints the paper\'s head and foot');
  const { unfurnished } = await typeAtMark(engine, head, 6);
  assert.deepEqual(unfurnished, [], 'every sheet draws a head and a foot after every key');
  assert.equal(printed(engine, 1), '数学演習第3回');
  assert.equal(printed(engine, 2, 'f'), '―2―');
});

/** The head the resident draws on sheet 1, where it draws one, is not the
 * head of the source before the edit. */
function notStale(t, engine, stale, when) {
  const text = printed(engine, 1);
  t.diagnostic(`${when}: band ${JSON.stringify(bandsOn(engine, 1))} runs "${text}"`);
  assert.ok(!stale(text), `${when}, sheet 1 reads "${text}": the head of the source before the edit`);
}
const springStale = (text) => text.includes('Spring') && !text.includes('Springfield');

// (Astra audit of #139) letters typed in the argument of a command that may
// store them rather than print them: `\issuedfor{Spring}` → `{Springfield}`,
// where \issuedfor \gdef's what the head prints. The band goes with the
// keystroke, as in ca21f57. It stayed, still reading "Spring", until the
// exact paper came.
test('a head band goes when letters are typed in an argument the head may read', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const text = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\newcommand{\issuedfor}[1]{\gdef\editionname{#1}}
\fancyhead[L]{Field report --- \editionname}
\begin{document}
\issuedfor{Spring}
\section*{Field observations}
${lorem('a', 20)}

${lorem('b', 40)}
\end{document}
`;
  const { engine, head } = await openWithHead(t, text);
  const at = text.indexOf('{Spring}') + '{Spring'.length;
  await engine.edit(at, at, 'field');
  assert.equal(head(), false, 'the head reading the argument is withdrawn at once');
  notStale(t, engine, springStale, 'with the keystroke');
  // (#139) the exact paper of the typed source brings its own head
  const info = await exactPaper(engine);
  notStale(t, engine, springStale, 'with the exact paper');
  assert.deepEqual(bandsOn(engine, 1), { h: info.id, f: info.id }, 'the band is the typed source\'s ("Springfield")');
});

// (Astra audit 2 of #139) letters in a starred command's argument, in an
// `lrbox` the head prints, and in any argument at all (`\textbf`) withdraw
// the band with the keystroke, as ca21f57 did. The first two kept "Spring"
// until the exact paper came.
const storedDoc = (head, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\NewDocumentCommand{\issuedfor}{s m}{\IfBooleanF{#1}{#2}\gdef\editionname{#2}}
\newsavebox{\reportbox}
\fancyhead[L]{Field report --- ${head}}
\begin{document}
${body}
\section*{Field observations}
${lorem('a', 20)} \textbf{bold BOLDHERE words} ${lorem('b', 4)}

${lorem('c', 40)}
\end{document}
`;
const storedCases = [
  ['a starred command\'s argument', storedDoc('\\editionname', '\\issuedfor*{Spring}'), '{Spring', 'field'],
  ['an lrbox the head prints', storedDoc('\\usebox{\\reportbox}', '\\begin{lrbox}{\\reportbox}Spring\\end{lrbox}'), '}Spring', 'field'],
  ['an argument printed where it stands', storedDoc('\\editionname', '\\issuedfor{Spring}'), 'BOLDHERE', 'x'],
];
for (const [name, text, anchor, typed] of storedCases) {
  test(`a head band goes when letters are typed in ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf(anchor) + anchor.length;
    await engine.edit(at, at, typed);
    assert.equal(head(), false, 'the band is withdrawn with the keystroke');
    // (the third case leaves the head as it was: "Spring" is right there)
    notStale(t, engine, typed === 'field' ? springStale : () => false, 'with the keystroke');
  });
}

// (Astra audit 3 of #139) the stored title, as an optional argument that
// runs across lines past a commented `]`, and in an `lrbox` a macro opens
// (`\starttitle`), on its line or in a paragraph of its own after it: the
// band goes with the keystroke, as ca21f57's did. It kept "Spring" until the
// exact paper came.
const titleDoc = (preamble, head, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
${preamble}
\fancyhead[L]{Field report --- ${head}}
\begin{document}
${body}
\section*{Field observations}
${lorem('a', 20)}

${lorem('c', 40)}
\end{document}
`;
const boxed = String.raw`\newsavebox{\reportbox}
\newcommand{\starttitle}{\begin{lrbox}{\reportbox}}\newcommand{\stoptitle}{\end{lrbox}}`;
const titleCases = [
  ['an optional argument across lines, past a commented `]`',
    titleDoc(String.raw`\newcommand{\issuedfor}[1][Draft]{\gdef\editionname{#1}}`, '\\editionname', '\\issuedfor[Western % formerly West]\nNorthern Spring]')],
  ['an lrbox a macro opened on its line', titleDoc(boxed, '\\usebox{\\reportbox}', '\\starttitle Northern district Spring\\stoptitle')],
  ['a paragraph of an lrbox a macro opened before it', titleDoc(boxed, '\\usebox{\\reportbox}', '\\starttitle\n\nNorthern district Spring\n\n\\stoptitle')],
];
for (const [name, text] of titleCases) {
  test(`a head band goes when the stored title is typed in ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf('Spring') + 'Spring'.length;
    await engine.edit(at, at, 'field');
    assert.equal(head(), false, 'the band is withdrawn with the keystroke');
    notStale(t, engine, springStale, 'with the keystroke');
  });
}

// (Astra audit 4 of #139) the edit withdraws every sheet's band, as ca21f57
// did: a section title typed on the last sheet is what sheet 1's head prints
// through `\nameref`; it kept "Spring" until the exact paper came. And
// backspacing an active `*` that set the head to "Provisional" left it there.
const laterTitle = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\usepackage{nameref}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\fancyhead[L]{Field report --- \nameref{site}}
\begin{document}
\section*{Field observations}
${lorem('a', 20)}

${lorem('c', 40)}

\clearpage
\section{Spring}\label{site}
The final station records are listed below.
\end{document}
`;
test('a head band goes when a later sheet\'s title an earlier head prints is typed', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, laterTitle);
  const at = laterTitle.indexOf('{Spring}') + '{Spring'.length;
  await engine.edit(at, at, 'field');
  assert.equal(head(), false, 'the band of sheet 1 is withdrawn with the keystroke');
  notStale(t, engine, springStale, 'with the keystroke');
});

const provisional = String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
\fancyhead[L]{Field report --- \editionname}
\catcode` + '`' + String.raw`\*=13
\def*{\gdef\editionname{Provisional}\textsuperscript{\textasteriskcentered}}
\begin{document}
\gdef\editionname{Confirmed}
\section{Field observations}

${lorem('a', 3)} Spring* ${lorem('b', 17)}

${lorem('c', 40)}
\end{document}
`;
test('a head band goes when a character is deleted, as an active one may be', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const { engine, head } = await openWithHead(t, provisional);
  const at = provisional.indexOf('Spring*') + 'Spring'.length;
  await engine.edit(at, at + 1, '');
  assert.equal(head(), false, 'the band is withdrawn with the keystroke');
  notStale(t, engine, (text) => text.includes('Provisional'), 'with the keystroke');
});

// (Astra audit 5 of #139) two insertions of plain prose kept a head of the
// source before them while a band the sheet had shown was kept: the final
// `n` of "Kaiserslauter", the first word an \everypar hook stores for the
// head ("Site register --- Kaiserslauter"), and a paragraph of prose that
// moves the \label a head's \pageref reads to the next sheet ("site
// inventory on page 1"). Sheet 1's band goes with the keystroke, as in
// ca21f57. (Astra's documents, sentence for sentence)
const S = 'The survey team visited the upper valley and checked the marks on each of the old boundary stones.';
const E = 'The entries below record the observations made during the second visit to the eastern ridge.';
const A = 'During the afternoon the field crew compared the samples with the notes kept at the station.';
const survey = (units, last = true) => [...Array.from({ length: units }, () => `${S} ${E} ${A}`), ...(last ? [S] : [])].join(' ');
const spring = survey(3).replace('the marks on', 'the marks in Spring on');
const surveyDoc = (head, defs, body) => String.raw`\documentclass{article}
\usepackage[letterpaper]{geometry}
\usepackage{fancyhdr}
\pagestyle{fancy}
\fancyhf{}
\fancyfoot[C]{\thepage}
\newcommand{\editionname}{Draft}
${defs}
\fancyhead[L]{${head}}
\begin{document}
${body}
\end{document}
`;
const stationRegister = surveyDoc('Site register --- \\editionname', String.raw`\def\stationentry#1 {\everypar{}\gdef\editionname{#1}\textbf{#1} }
\newcommand{\newstation}{\everypar{\stationentry}}`, String.raw`\gdef\editionname{Site notes}
\section*{Survey stations}

\newstation

Kaiserslauter Germany

${spring}

${survey(3, false)}


${survey(9)}
${survey(9)}

${survey(9)}
`);
const inventoryPages = surveyDoc('Field report --- site inventory on page \\pageref{inventory}',
  String.raw`\NewDocumentCommand{\issuedfor}{s m}{\IfBooleanF{#1}{#2}\gdef\editionname{#2}}`, String.raw`\issuedfor*{Summer}
\section*{Field observations}


${spring}

${survey(3, false)}


${survey(6, false)} 

\noindent\textbf{Site inventory.}\label{inventory} ${survey(3)}
${survey(9)}

${survey(9)}
`);
const inventoryProse = ' The crew also inspected the old stone wall along the north field. They measured the distance between markers and checked the inscriptions against the map. At the second gate the foundations were visible beneath the roots of a fallen tree. Both courses of stone continued east of the path. The lower course could be traced as far as the bend in the stream. Farther downstream the bank had collapsed and the water covered the remaining stones. On the return walk the crew photographed the gate from the lane and from the meadow. The photographs include a scale and a card giving the date of the visit. The plan in the archive shows a second entrance near the orchard. No trace of that entrance was visible from the lane. Access from the orchard will be needed to establish its position.';
const auditFive = [
  ['a letter is typed in the first word an \\everypar hook stores for the head', stationRegister, 'Kaiserslauter', 'n',
    (text) => text.includes('Kaiserslauter') && !text.includes('Kaiserslautern')],
  ['typed prose moves the label a head\'s \\pageref reads to the next sheet', inventoryPages, 'in Spring on each of the old boundary stones.', inventoryProse,
    (text) => /page1$/.test(text)],
];
for (const [name, text, anchor, typed, stale] of auditFive) {
  test(`a head band goes when ${name}`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const { engine, head } = await openWithHead(t, text);
    const at = text.indexOf(anchor) + anchor.length;
    await engine.edit(at, at, typed);
    assert.equal(head(), false, 'the band of sheet 1 is withdrawn with the keystroke');
    notStale(t, engine, stale, 'with the keystroke');
  });
}
