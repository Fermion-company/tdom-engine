// tex64-internal #150: one macro that adds paint at shipout
// (\AddToHookNext{shipout/background}) made a 435-page book recompile-only.
// The pages from such a call on wait for their exact paper; the pages before
// it, and every page of a book that only shows the call, are edited as usual
// (ship-paint.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { classifyDocument } from '../engine/checkpoint/safety.js';
import { classifyStructuralAliases, classifyStructuralAliasesOfBlocks } from '../engine/checkpoint/structural-aliases.js';
import { addsShipPaint, markShipPaint, mayPaintAtShipout, placeShipPaint, shipPaintPages, textAsRead } from '../engine/checkpoint/ship-paint.js';
import { segmentBody } from '../engine/segmenter.js';
import { fnv1a } from '../engine/hash.js';
import { drain } from '../tools/harness.mjs';
import { texReady } from './helpers/paper-compare.js';

const T = String.raw;
const PRE = T`\documentclass{article}
\usepackage{xcolor}
`;
const GLASS = T`\NewDocumentCommand{\LiquidGlassBox}{m}{%
  \AddToHookNext{shipout/background}{\put(0,-\paperheight){\color{blue!25}\rule{\paperwidth}{\paperheight}}}%
  \fbox{#1}}
`;

// ------------------------------------------------------------- the gate

test('a macro that adds paint at shipout no longer makes the document recompile-only', () => {
  const body = 'Text.\n\n\\LiquidGlassBox{demo}\n\nMore.';
  const verdict = classifyDocument(PRE + GLASS, body);
  assert.deepEqual([verdict.safe, verdict.reasons], [true, []]);
  const aliases = classifyStructuralAliases(PRE + GLASS, body);
  assert.deepEqual(aliases.shipoutPaint, ['\\LiquidGlassBox']);
  assert.deepEqual(aliases.scopes.map((s) => [s.key, s.scope, s.authority]), [['\\LiquidGlassBox', 'page', 'canonical']]);
  // (no boundary for the segmenter)
  assert.deepEqual(aliases.segmentEvents, []);
  // written out in the body, on either of the two hooks, lasting or not
  for (const call of [T`\AddToHookNext{shipout/background}{x}`, T`\AddToHook{shipout/foreground}{x}`, T`\AddToHook{ shipout/background }{x}`]) {
    assert.equal(classifyDocument(PRE, `Text.\n\n${call}\n\nMore.`).safe, true, call);
  }
  // through a second macro, and through an environment
  assert.equal(classifyDocument(PRE + GLASS + T`\newcommand{\Demo}{\LiquidGlassBox{a}}`, T`\Demo`).safe, true);
  const env = PRE + T`\newenvironment{glass}{\AddToHookNext{shipout/background}{x}\begin{center}}{\end{center}}`;
  assert.equal(classifyDocument(env, T`\begin{glass}a\end{glass}`).safe, true);
  assert.deepEqual(classifyStructuralAliases(env, T`\begin{glass}a\end{glass}`).shipoutPaint, ['env:glass']);
});

test('a package that only paints pages keeps the document resident, every page on its exact paper', () => {
  for (const name of ['draftwatermark', 'eso-pic', 'background', 'xwatermark']) {
    const gate = classifyDocument(`\\documentclass{article}\n\\usepackage{${name}}\n`, 'Body.');
    assert.equal(gate.safe, true, name);
    assert.equal(gate.previewPolicy, 'shipping-exact', name);
    assert.ok(gate.previewReasons.includes(`page paint (package ${name})`), name);
  }
  // hooks for any code at shipout stay document-wide, and so does a paint
  // hook the preamble fills itself
  assert.equal(classifyDocument(T`\documentclass{article}
\AddToHook{shipout/background}{\put(0,-\paperheight){\rule{1cm}{1cm}}}
`, 'Body.').safe, false);
  assert.equal(classifyDocument(T`\documentclass{article}\usepackage{everypage}`, 'Body.').safe, false);
  assert.equal(classifyDocument(T`\documentclass{article}\AddToHook{shipout/before}{\global\setbox\ShipoutBox\vbox{}}`, 'Body.').safe, false);
});

test('the shipout hooks that can discard or rebuild a page stay document-wide', () => {
  const unsafe = (preamble, body) => assert.equal(classifyDocument(preamble, body).safe, false, `${preamble}|${body}`);
  unsafe(PRE, T`\AddToHook{shipout/before}{x}`);
  unsafe(PRE, T`\AddToHookNext{shipout/after}{x}`);
  unsafe(PRE, T`\AddToHook{shipout}{x}`);
  unsafe(PRE, T`\AtBeginShipoutNext{x}`);
  unsafe(PRE + T`\newcommand{\Bad}{\AddToHook{shipout/before}{x}}`, T`\Bad`);
  unsafe(PRE + T`\newcommand{\Bad}{\AddToHookNext{shipout/background}{x}\AddToHook{shipout/before}{y}}`, T`\Bad`);
  // Paint the preamble adds is on pages no block stands for.
  unsafe(PRE + T`\AddToHook{shipout/background}{x}`, 'Text.');
  unsafe(PRE + GLASS + T`\LiquidGlassBox{a}`, 'Text.');
});

test('a hook name written the expl3 way, with spaces around it and around the slash, is the same hook', () => {
  // (tex64-internal #150: the book defines its macro under \ExplSyntaxOn,
  // where "{ shipout / background }" is the name without its spaces)
  const body = T`Text.

\ExplSyntaxOn
\cs_new_protected:Npn \__glass_reserve:n #1
  { \AddToHookNext { shipout / background }
      { \put (0,0) {#1} } }
\NewDocumentCommand \SpacedGlassBox { m }
  { \__glass_reserve:n {#1} \fbox {#1} }
\ExplSyntaxOff

\SpacedGlassBox{demo}

More.`;
  const verdict = classifyDocument(PRE, body);
  assert.deepEqual([verdict.safe, verdict.reasons], [true, []]);
  assert.ok(classifyStructuralAliases(PRE, body).shipoutPaint.includes('\\SpacedGlassBox'));
  // written out, on either hook
  for (const call of [T`\AddToHookNext { shipout / background } {x}`, T`\AddToHook{shipout /foreground}{x}`, T`\AddToHook{ shipout/ background }{x}`]) {
    assert.equal(classifyDocument(PRE, `Text.\n\n${call}\n\nMore.`).safe, true, call);
    assert.equal(mayPaintAtShipout(call), true, call);
  }
  // the other shipout hooks stay document-wide however they are spaced
  const unsafe = (preamble, text) => assert.equal(classifyDocument(preamble, text).safe, false, `${preamble}|${text}`);
  unsafe(PRE, T`\AddToHook { shipout / before } {x}`);
  unsafe(PRE, T`\AddToHookNext{ shipout / after }{x}`);
  unsafe(PRE + T`\newcommand{\Bad}{\AddToHook { shipout / before } {x}}`, T`\Bad`);
  unsafe(PRE + T`\newcommand{\Bad}{\AddToHookNext { shipout / background } {x}\AddToHook { shipout / before } {y}}`, T`\Bad`);
  // paint the preamble adds stays document-wide too
  unsafe(PRE + T`\AddToHook { shipout / background } {x}`, 'Text.');
});

test('the gate says where each block calls for paint: a call, not a definition or a comment', () => {
  const call = T`Before. \LiquidGlassBox{a} after.`;
  const late = T`\AtEndDocument{\LiquidGlassBox{end}}`;
  const texts = [
    GLASS.trimEnd(), // (defined in the body)
    T`Plain. % \LiquidGlassBox{in a comment}`,
    call,
    late,
    T`\begin{verbatim}
\LiquidGlassBox{shown}
\end{verbatim}`,
    T`Text \AddToHook{shipout/background }{x} more.`,
  ];
  const verdict = classifyStructuralAliasesOfBlocks(PRE, texts);
  assert.deepEqual([verdict.safe, verdict.shipoutPaintUsed], [true, true]);
  assert.deepEqual([...verdict.shipoutPaintAt].map(([text, at]) => [texts.indexOf(text), at]),
    [[2, [call.indexOf('\\Liquid')]], [3, [late.indexOf('\\Liquid')]], [5, [5]]]);
  // no call anywhere: nothing to look up on a keystroke
  assert.equal(classifyStructuralAliasesOfBlocks(PRE + GLASS, ['Plain.', 'More.']).shipoutPaintAt, null);
});

// ------------------------------------------------------------ the pages

const page = (number, ...ids) => ({ number, draw: ids.map((blockId) => ({ u: { blockId }, y: 0 })) });
const CALL = T`\LiquidGlassBox{x}`;
const NAMES = ['\\LiquidGlassBox'];
/** Blocks a…, a blank line between them (none before those named in
 * `joined`): those named in `painters` hold a call. */
function blocksOf(ids, painters, { joined = [], texts = {} } = {}) {
  let at = 0;
  return ids.map((id) => {
    const text = `${texts[id] ?? (painters.includes(id) ? `${id} ${CALL}` : `${id} text`)}\n`;
    const start = at + (joined.includes(id) ? 0 : 1);
    at = start + text.length;
    return { id, text, start, end: at, hash: fnv1a(text), galley: {} };
  });
}
const gateOf = (blocks, more = {}) => ({
  shipPaintNames: NAMES,
  shipPaintAt: new Map(blocks.filter((b) => b.text.includes(CALL)).map((b) => [b.text, [b.text.indexOf(CALL)]])),
  ...more,
});
/** The block each page waits for (the mark without what the paint is made from). */
const marks = (pages) => pages.map((p) => p.shipPaint?.split(':')[0] ?? '-').join(' ');
function marked(pages, blocks, everywhere = false, gate = gateOf(blocks)) {
  markShipPaint(pages, placeShipPaint(pages, blocks, gate), blocks, gate, everywhere);
  return marks(pages);
}

test('a call marks every page from the one open when it is read', () => {
  const pages = () => [page(1, 'a'), page(2, 'a', 'b'), page(3, 'b', 'c'), page(4, 'c', 'd'), page(5, 'e'), page(6, 'e')];
  const ids = ['a', 'b', 'c', 'd', 'e'];
  assert.equal(marked(pages(), blocksOf(ids, [])), '- - - - - -');
  // c begins on page 3, where what precedes it ends; TeX may still have
  // page 2 open with the first of those lines read
  assert.equal(marked(pages(), blocksOf(ids, ['c'])), '- c c c c c');
  // e opens page 5: page 4, where d ends, may not have shipped
  assert.equal(marked(pages(), blocksOf(ids, ['e'])), '- - e e e e');
  // two of them: from the earlier
  assert.equal(marked(pages(), blocksOf(ids, ['e', 'c'])), '- c c c c c');
  assert.equal(marked(pages(), blocksOf(ids, ['a'])), 'a a a a a a');
  // the pages a block accounts for, as the exact paper's account is compared with
  const blocks = blocksOf(ids, ['e']);
  assert.deepEqual([...shipPaintPages(pages(), placeShipPaint(pages(), blocks, gateOf(blocks)))], [3, 4, 5, 6]);
  assert.deepEqual([...shipPaintPages(pages(), null)], []);
  // the marks of an earlier layout go when the call does; paint no block
  // accounts for marks every page
  const p = pages();
  assert.equal(marked(p, blocksOf(ids, ['c'])), '- c c c c c');
  assert.equal(marked(p, blocksOf(ids, [])), '- - - - - -');
  assert.equal(marked(p, blocksOf(ids, []), true), '* * * * * *');
  assert.equal(marked(p, blocksOf(ids, ['e']), true), '* * * * * *');
});

test('a block not parted from the one before it may be read while that paragraph is open', () => {
  const pages = () => [page(1, 'a'), page(2, 'a', 'b'), page(3, 'b'), page(4, 'b', 'c'), page(5, 'c', 'd')];
  const ids = ['a', 'b', 'c', 'd'];
  // a blank line before c: b's lines are on their pages when c is read
  assert.equal(marked(pages(), blocksOf(ids, ['c'])), '- - c c c');
  // none (c begins with a sectioning command): b's paragraph, which begins
  // on page 2, may still be open, and page 1 may not have shipped
  assert.equal(marked(pages(), blocksOf(ids, ['c'], { joined: ['c'] })), 'c c c c c');
  assert.equal(marked([page(1, 'a'), page(2, 'a'), ...pages().slice(1).map((p) => ({ ...p, number: p.number + 1 }))],
    blocksOf(ids, ['c'], { joined: ['c'] })), '- c c c c c');
  // as far back as the blocks run on, and no further
  assert.equal(marked(pages(), blocksOf(ids, ['d'], { joined: ['d'] })), '- - d d d');
  assert.equal(marked(pages(), blocksOf(ids, ['d'], { joined: ['c', 'd'] })), 'd d d d d');
  // blocks of different files, or with no place in the source, are not known to be parted
  const files = blocksOf(ids, ['c']);
  files[2].file = 'chapter.tex';
  assert.equal(marked(pages(), files), 'c c c c c');
  assert.equal(marked(pages(), blocksOf(ids, ['c']).map(({ start, end, ...rest }) => rest)), 'c c c c c');
});

test('the blocks the segmenter cuts: parted at a blank line, not at a heading or after a command on a line alone', () => {
  const text = `A para.\n\nB para\nmore.\n\\section{C} ${CALL}\nC text.\n\n\\tableofcontents\nD ${CALL}\n\n\n\nE ${CALL}`;
  const blocks = segmentBody(text, 100, {}).map((seg, i) => ({ ...seg, id: 'abcde'[i] ?? 't', galley: {} }));
  assert.deepEqual(blocks.map((b) => b.text.trim().slice(0, 9)), ['A para.', 'B para\nmo', '\\section{', '\\tableofc', `D ${CALL}`.slice(0, 9), `E ${CALL}`.slice(0, 9)]);
  const [a, b, c, toc, d, e] = blocks.map((block) => block.id);
  const pages = () => [page(1, a), page(2, a), page(3, b), page(4, b), page(5, c), page(6, c), page(7, toc), page(8, toc), page(9, d), page(10, e)];
  const only = (id) => {
    const gate = { shipPaintNames: NAMES, shipPaintAt: new Map(blocks.filter((x) => x.id === id).map((x) => [x.text, [x.text.indexOf(CALL)]])) };
    const p = pages();
    return placeShipPaint(p, blocks, gate).from;
  };
  // the heading follows B's paragraph with no blank line: B's lines (pages
  // 3 and 4) may not be on a page yet, and A ends on page 2
  assert.equal(only(c), 1);
  // the line after \tableofcontents: the contents (pages 7 and 8) may not
  // be either, and C ends on page 6
  assert.equal(only(d), 5);
  // blank lines before E: D ends on page 9
  assert.equal(only(e), 8);
});

test('a block still to be set places nothing', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const pages = () => [page(1, 'a'), page(2, 'a'), page(3, 'b'), page(4, 'b', 'c')].map((p) => ({ ...p, pendingExact: ['d'] }));
  // (d, after the block that adds the paint, has no galley yet: its mark is on every page)
  assert.equal(marked(pages(), blocksOf(ids, ['c'])), '- - c c');
  // the block that adds the paint is the one still to be set: after what precedes it
  const waiting = () => [page(1, 'a'), page(2, 'a'), page(3, 'b'), page(4, 'b')].map((p) => ({ ...p, pendingExact: ['c'] }));
  assert.equal(marked(waiting(), blocksOf(['a', 'b', 'c'], ['c'])), '- - c c');
});

test('the mark of a waiting page says what the paint is made from', () => {
  const pages = () => [page(1, 'a'), page(2, 'b'), page(3, 'c'), page(4, 'd')];
  const ids = ['a', 'b', 'c', 'd'];
  const mark = (blocks, more) => {
    const p = pages();
    assert.equal(marked(p, blocks, false, gateOf(blocks, more)), 'c c c c');
    return p[3].shipPaint;
  };
  const base = mark(blocksOf(ids, ['c', 'd']));
  assert.match(base, /^c:[0-9a-z]+$/i);
  assert.equal(mark(blocksOf(ids, ['c', 'd'])), base);
  // prose of a block that adds no paint: the same paint
  assert.equal(mark(blocksOf(ids, ['c', 'd'], { texts: { a: 'a other text' } })), base);
  // the text of a block that adds some, the first or a later one
  assert.notEqual(mark(blocksOf(ids, ['c', 'd'], { texts: { c: `c ${CALL} x` } })), base);
  assert.notEqual(mark(blocksOf(ids, ['c', 'd'], { texts: { d: `d ${CALL} x` } })), base);
  // the definitions of the body, the preamble
  assert.notEqual(mark(blocksOf(ids, ['c', 'd']), { shipPaintDefs: 'other' }), base);
  assert.notEqual(mark(blocksOf(ids, ['c', 'd']), { preHash: 'other' }), base);
  // paint no block accounts for: the whole source
  const whole = (blocks, preHash = 'p') => {
    const p = pages();
    assert.equal(marked(p, blocks, true, { ...gateOf(blocks), preHash }), '* * * *');
    return p[0].shipPaint;
  };
  const all = whole(blocksOf(ids, []));
  assert.match(all, /^\*:[0-9a-z]+$/i);
  assert.equal(whole(blocksOf(ids, [])), all);
  assert.notEqual(whole(blocksOf(ids, [], { texts: { a: 'a other text' } })), all);
  assert.notEqual(whole(blocksOf(ids, []), 'q'), all);
  // (a blank line more between two blocks: the same texts at other places)
  assert.notEqual(whole(blocksOf(ids, []).map((block, i) => (i < 2 ? block : { ...block, start: block.start + 1, end: block.end + 1 }))), all);
});

test('the definitions of the body as one value: what they define, not the prose beside them', () => {
  const defs = (texts) => classifyStructuralAliasesOfBlocks(PRE, texts).shipoutPaintDefs;
  const glass = (colour) => T`\newcommand{\Glass}{\AddToHookNext{shipout/background}{\color{${colour}}x}}`;
  const use = T`Text \Glass more.`;
  const base = defs([`Prose. ${glass('blue')}`, use]);
  assert.equal(typeof base, 'string');
  assert.equal(defs([`Other prose. ${glass('blue')}`, use]), base);
  assert.equal(defs([`Prose. ${glass('blue')}`, use, 'A paragraph more.']), base);
  assert.notEqual(defs([`Prose. ${glass('red')}`, use]), base);
  assert.notEqual(defs([`Prose. ${glass('blue')}`, T`\newcommand{\Other}{y}`, use]), base);
  // no call in the body: nothing to keep
  assert.equal(defs([`Prose. ${glass('blue')}`, 'No use.']), null);
});

test('a block without a line of its own is placed after what precedes it', () => {
  const ids = ['a', 'b', 'c'];
  assert.equal(marked([page(1, 'a'), page(2, 'a'), page(3, 'c'), page(4, 'c')], blocksOf(ids, ['b'])), 'b b b b');
  assert.equal(marked([page(1, 'a'), page(2, 'a'), page(3, 'a', 'c'), page(4, 'c')], blocksOf(ids, ['b'])), '- b b b');
  // nothing before it
  assert.equal(marked([page(1, 'c'), page(2, 'c')], blocksOf(['b', 'c'], ['b'])), 'b b');
});

test('a float and a footnote do not say where their block was read', () => {
  const ids = ['a', 'b', 'c'];
  // b's figure went to the top of page 1; b's own lines begin on page 3
  const floated = () => {
    const pages = [page(1, 'a'), page(2, 'a'), page(3, 'a', 'b'), page(4, 'b', 'c'), page(5, 'c')];
    pages[0].draw.unshift({ u: { blockId: 'b' }, y: 0, float: {} });
    return pages;
  };
  assert.equal(marked(floated(), blocksOf(ids, ['b'])), '- b b b b');
  // a's figure landed on page 4 and a footnote of a's ran on to page 3: a's
  // lines end on page 2, where c (a block with no line of its own before
  // page 4) is read after b, an empty block
  const late = [page(1, 'a'), page(2, 'a'), page(3), page(4, 'c'), page(5, 'c')];
  const foot = { blockId: 'a' };
  late[2].draw.push({ u: foot, y: 0 });
  late[2].feet = [{ e: { units: [foot] } }];
  late[3].draw.unshift({ u: { blockId: 'a', isFloat: {} }, y: 0 });
  assert.equal(marked(late, blocksOf(ids, ['c'])), 'c c c c c');
});

test('a call TeX did not read as a command does not count', () => {
  const text = `Intro.\n\\KKcodeS\n${CALL}\n\\KKcodeE ${CALL}`;
  const at = [text.indexOf(CALL)];
  const gate = { shipPaintNames: NAMES, shipPaintAt: new Map([[text, at]]) };
  const hex = '*5CLiquidGlassBox*7Bx*7D';
  const adds = (galley) => addsShipPaint({ id: 'b', text, galley }, gate);
  // no report of a job that read this text: as written
  assert.equal(adds(undefined), true);
  assert.equal(adds({}), true);
  // the line of the call was turned into text before TeX read it
  const report = (changed, more = {}) => textAsRead(text, 'prelude\n', { changed, quiet: true, ...more });
  const shown = report([[3, '\\KKcodeS', '\\KKlvStart*'], [4, CALL, hex]]);
  assert.deepEqual(shown, { source: text, lines: { 1: '\\KKlvStart*', 2: hex }, literal: null, quiet: true });
  assert.equal(adds({ tdomReadAs: shown }), false);
  // the job changed the paint hooks all the same
  assert.equal(adds({ tdomReadAs: report([[4, CALL, hex]], { quiet: false }) }), true);
  // what TeX read still names the call
  assert.equal(adds({ tdomReadAs: report([[4, CALL, `\\par ${CALL}`]]) }), true);
  // a line that only gained an ending was read as written
  assert.equal(report([[4, CALL, `${CALL}\u{FFFFF}`]]), null);
  // another line of the body (the prelude's, or a line count that is off)
  assert.equal(report([[3, CALL, hex]]), null);
  assert.equal(report([[1, 'prelude', hex]]), null);
  // a job that stopped on an error, a galley of another text
  assert.equal(adds({ closure: 'error', tdomReadAs: shown }), true);
  assert.equal(adds({ tdomReadAs: { ...shown, source: `${text} ` } }), true);
  // read while no character of the line was an escape character
  const verbatim = textAsRead(text, 'prelude\n', { literal: [[3, 5]], quiet: true });
  assert.deepEqual(verbatim.literal, [[1, 3]]);
  assert.equal(adds({ tdomReadAs: verbatim }), false);
  assert.equal(adds({ tdomReadAs: textAsRead(text, 'prelude\n', { literal: [[2, 3]], quiet: true }) }), true);
  assert.equal(adds({ tdomReadAs: textAsRead(text, 'prelude\n', { literal: [[3, 5]], quiet: false }) }), true);
  // a second call of the block that was read as a command
  const both = { shipPaintNames: NAMES, shipPaintAt: new Map([[text, [at[0], text.lastIndexOf(CALL)]]]) };
  assert.equal(addsShipPaint({ id: 'b', text, galley: { tdomReadAs: shown } }, both), true);
  // what a full job's reading says of the gate's calls is kept with it
  const full = (changed, calls = at) => textAsRead(text, 'prelude\n', { changed, quiet: true }, { at: calls, names: NAMES });
  assert.equal(full([[4, CALL, hex]]).counted, false);
  assert.equal(full([[4, CALL, hex]], both.shipPaintAt.get(text)).counted, true);
  assert.equal(full([[4, CALL, `\\par ${CALL}`]]).counted, true);
  // a cold preview read the block from an older checkpoint: its reading
  // counts only after a full job that said the same of the text before
  const cold = textAsRead(text, 'prelude\n', { changed: [[4, CALL, hex]], quiet: true }, null, true);
  assert.equal(cold.cold, true);
  const after = (previousGalley) => addsShipPaint({ id: 'b', text, galley: { tdomReadAs: cold }, previousGalley }, gate);
  assert.equal(after(undefined), true);
  assert.equal(after({}), true);
  assert.equal(after({ tdomReadAs: { source: 'before', quiet: true, counted: true } }), true);
  assert.equal(after({ tdomReadAs: { source: 'before', quiet: true, counted: false } }), false);
  // the names that count where a line was rewritten
  assert.equal(mayPaintAtShipout(T`\LiquidGlassBoxes{a}`, NAMES), false);
  assert.equal(mayPaintAtShipout(T`\end{glass}`, ['env:glass']), true);
  assert.equal(mayPaintAtShipout(T`\AddToHookNext{shipout/background}{x}`, null), true);
  assert.equal(mayPaintAtShipout(T`\AddToHookNext{shipout/before}{x}`, NAMES), false);
});

// ----------------------------------------------------------- the engine

const words = 'The quick survey of the field begins with the plain statement of the problem and continues with the evidence that was gathered over the season by the three groups working apart from one another.';
// (tags: words the font sets as one run, with no kern inside)
const para = (tag, n = 6) => `${tag} ${Array.from({ length: n }, () => words).join(' ')}`;
const body = (mid, early = 'Early.') => [
  T`\section{One}`, para('Sigma1'), early,
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => para(`Sigma${i}`)),
  T`\section{Two}`, ...[1, 2, 3].map((i) => para(`Beta${i}`)),
  mid,
  ...[1, 2, 3].map((i) => para(`Gamma${i}`)),
  T`\section{Three}`, ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => para(`Delta${i}`)),
].join('\n\n');
const doc = (preamble, mid, early) => `${PRE}${preamble}\\begin{document}\n${body(mid, early)}\n\\end{document}\n`;

async function opened(t, text, { canonical = false, files = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-ship-paint-'));
  for (const [name, content] of Object.entries(files ?? {})) writeFileSync(path.join(root, name), content);
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work'), ...(files ? { docDir: root } : {}) });
  if (!canonical) engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(text);
  await drain(engine, 120_000);
  return engine;
}
/** The pages whose display list waits for paint added at shipout. */
const waiting = (engine) => engine.getDisplayLists()
  .filter((dl) => dl.commands.some((c) => c.op === 'canon' && c.src === '_shipout')).map((dl) => dl.page);
const pageOf = (engine, word) => engine.getDisplayLists()
  .find((dl) => dl.commands.some((c) => typeof c.text === 'string' && c.text.includes(word)))?.page;
/** What the paint page `n` waits for is made from, as its list says. */
const paintOf = (engine, n) => engine.getDisplayLists().find((dl) => dl.page === n)
  ?.commands.find((c) => c.op === 'canon' && c.src === '_shipout')?.paint;
/** The pages that wait run from the one before the call (or the one before
 * that, when what precedes the call ends there) to the last. */
function waitsFrom(engine, at) {
  const pages = waiting(engine);
  const last = engine.pages.length;
  assert.ok(pages.length && pages[0] >= at - 2 && pages[0] <= at - 1, `pages ${pages} wait; the call stands on page ${at}`);
  assert.deepEqual(pages, Array.from({ length: last - pages[0] + 1 }, (_, i) => pages[0] + i));
  return pages[0];
}
async function type(engine, at, text, remove = 0) {
  await engine.edit(at, at + remove, text);
  await drain(engine, 120_000);
}
/** The exact paper of the current source has landed and been read. */
async function settled(engine) {
  for (let i = 0; i < 40; i++) {
    await drain(engine, 120_000);
    await engine.canonical.settle();
    if (engine.canonical.last?.rev === engine.srcRev) break;
  }
  await drain(engine, 120_000);
  assert.equal(engine.canonical.last?.rev, engine.srcRev, 'the exact paper caught up with the source');
}

test('the pages from a call on wait for the exact paper; the pages before it are edited as before',
  { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const call = T`\LiquidGlassBox{demo box}`;
    const engine = await opened(t, doc(GLASS, call), { canonical: true });
    assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
    const at = pageOf(engine, 'demo');
    assert.ok(at > 3, `the call stands on page ${at}`);
    const from = waitsFrom(engine, at);
    // a key on a page before it: that page's list is drawn by the resident alone
    let source = engine.getSource();
    await type(engine, source.indexOf('Sigma2') + 6, 'x');
    assert.equal(pageOf(engine, 'Sigma2x'), 1);
    assert.equal(waitsFrom(engine, at), from);
    // a key on a page after it: its text is in the list, and the list still waits
    source = engine.getSource();
    await type(engine, source.indexOf('Delta6') + 6, 'y');
    assert.ok(waiting(engine).includes(pageOf(engine, 'Delta6y')), `Delta6y on page ${pageOf(engine, 'Delta6y')}, pages ${waiting(engine)} wait`);
    // the exact paper painted the page of the call, and no page that does not wait
    await settled(engine);
    assert.deepEqual(engine.canonical.last.shipPaint, { pages: [at] });
    assert.equal(engine.shipPaintStray, false);
    assert.equal(waitsFrom(engine, at), from);
    // a key in the block of the call: no line of the last page moves, and
    // its list is another all the same (the paper it shows was made before)
    const last = engine.pages.length;
    const made = paintOf(engine, last);
    assert.match(made, /^b\d+:/);
    const bodyOf = (n) => engine.getDisplayLists().find((dl) => dl.page === n).body;
    const body = bodyOf(last);
    await type(engine, engine.getSource().indexOf('demo box') + 8, 'es');
    const remade = paintOf(engine, last);
    assert.match(remade, /^b\d+:/);
    assert.notEqual(remade, made);
    // (what keeps an exact page of an earlier source on the paper: web/app.js canonicalShowsBody)
    assert.notEqual(bodyOf(last), body);
    // a key in another block: the same paint
    await type(engine, engine.getSource().indexOf('Sigma3') + 6, 'z');
    assert.equal(paintOf(engine, last), remade);
    // the call deleted: no page waits; typed again: the same pages wait
    source = engine.getSource();
    const typed = T`\LiquidGlassBox{demo boxes}`;
    const where = source.indexOf(typed);
    await type(engine, where, 'Plain.', typed.length);
    assert.deepEqual(waiting(engine), []);
    await type(engine, where, call, 'Plain.'.length);
    assert.equal(waitsFrom(engine, at), from);
    // the block moved a page on: the pages that wait begin a page later
    source = engine.getSource();
    await type(engine, source.indexOf('Beta1'), T`\clearpage\null\clearpage `);
    const moved = pageOf(engine, 'demo');
    assert.ok(moved > at, `the call moved from page ${at} to page ${moved}`);
    assert.ok(waitsFrom(engine, moved) > from);
  });

test('a heading of the document\'s own that adds paint before it ends the paragraph above it',
  { skip: !texReady && 'lualatex not installed' }, async (t) => {
    // (no blank line above the heading: TeX reads it with the paragraph open,
    // none of whose lines is on a page yet)
    const heading = T`\let\PlainSubsection\subsection
\renewcommand{\subsection}[1]{\AddToHookNext{shipout/background}{\put(0,-\paperheight){\color{blue!25}\rule{\paperwidth}{\paperheight}}}\PlainSubsection{#1}}
`;
    // (a paragraph of more than three pages)
    const mid = `${para('Long', 64)}\n\\subsection{Late}\n${para('After', 2)}`;
    const gate = classifyDocument(PRE + heading, body(mid));
    assert.deepEqual([gate.safe, gate.reasons], [true, []]);
    const engine = await opened(t, doc(heading, mid), { canonical: true });
    assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
    const begins = pageOf(engine, 'Long');
    const late = pageOf(engine, 'Late');
    assert.ok(begins > 3 && late > begins + 2, `the paragraph begins on page ${begins}, the heading stands on page ${late}`);
    const pages = waiting(engine);
    assert.ok(pages[0] <= begins && pages[0] >= begins - 2, `pages ${pages} wait; the paragraph begins on page ${begins}`);
    assert.deepEqual(pages, Array.from({ length: engine.pages.length - pages[0] + 1 }, (_, i) => pages[0] + i));
    await settled(engine);
    // the exact paper painted the page that was open, not the heading's
    assert.deepEqual(engine.canonical.last.shipPaint, { pages: [begins] });
    assert.equal(engine.shipPaintStray, false);
  });

test('a call a verbatim environment of the document\'s own shows marks no page', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  // (the gate does not know the environment: it reads the call as a use)
  const listing = T`\usepackage{fancyvrb}
\DefineVerbatimEnvironment{texcode}{Verbatim}{frame=single}
`;
  const shown = T`\begin{texcode}
\LiquidGlassBox{demo box}
\AddToHook{shipout/background}{\put(0,0){x}}
\end{texcode}`;
  assert.deepEqual(classifyStructuralAliases(PRE + listing + GLASS, body(shown)).scopes.map((s) => s.key),
    ['\\LiquidGlassBox', '\\AddToHook']);
  const engine = await opened(t, doc(listing + GLASS, shown), { canonical: true });
  assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
  const block = engine.blocks.find((b) => b.text.includes('texcode'));
  assert.equal(block.rescued, false);
  assert.deepEqual([block.galley.tdomReadAs?.literal, block.galley.tdomReadAs?.quiet], [[[1, 2]], true]);
  assert.deepEqual(waiting(engine), []);
  const source = engine.getSource();
  await type(engine, source.indexOf('Gamma1') + 6, 'y');
  assert.ok(pageOf(engine, 'Gamma1y') > 3);
  assert.deepEqual(waiting(engine), []);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [] });
  assert.equal(engine.shipPaintStray, false);
  // the call typed before the environment begins, on its line: read as a command
  await type(engine, engine.getSource().indexOf(T`\begin{texcode}`), T`\LiquidGlassBox{run} `);
  waitsFrom(engine, pageOf(engine, 'run'));
});

// The book of tex64-internal #150 shows its demo code with KKluaverb: a
// process_input_buffer scanner makes the lines from \KKcodeS to \KKcodeE
// literal characters before TeX reads them. The definition and the call
// stand there; the gate reads both as code, and the book runs neither.
// (A stand-in: \KKcodeS and \KKcodeE are \relax as in the package, and the
// scanner can be switched off, as \KKvScanOff does.)
const SCANNER = {
  'kkstandin.sty': T`\RequirePackage{luatexbase}
\newcommand{\KKcodeS}{\relax}
\newcommand{\KKcodeE}{\relax}
\directlua{dofile(kpse.find_file("kkstandin.lua", "tex"))}
`,
  'kkstandin.lua': T`local inside = false
kkstandin_enabled = true
luatexbase.add_to_callback("process_input_buffer", function(line)
  if not kkstandin_enabled then return nil end
  if not inside then
    local s = line:find("\\KKcodeS", 1, true)
    if not s then return nil end
    inside = true
    return line:sub(1, s - 1) .. "\\par\\begingroup\\ttfamily\\noindent "
  end
  local e = line:find("\\KKcodeE", 1, true)
  if e then
    inside = false
    return "\\par\\endgroup " .. line:sub(e + 8)
  end
  return (line:gsub(".", function(c) return string.format("\\char%d{}", c:byte()) end)) .. "\\par\\noindent "
end, "kkstandin")
`,
};
const LITERAL = `\\KKcodeS\n${GLASS.trimEnd()}\n\\LiquidGlassBox{demo box}\n\\KKcodeE`;

test('a definition and a call inside a literal a line scanner makes mark no page', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const preamble = T`\usepackage{kkstandin}
`;
  const gate = classifyDocument(PRE + preamble, body(LITERAL));
  assert.deepEqual([gate.safe, gate.reasons], [true, []]);
  const engine = await opened(t, doc(preamble, LITERAL), { canonical: true, files: SCANNER });
  assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
  const shown = engine.blocks.find((b) => b.text.includes('KKcodeS'));
  assert.ok(shown.text.includes('KKcodeE'), 'the literal is one block');
  // (the gate read the call; the job read the line as the scanner left it)
  assert.equal(engine.shipPaintAt.get(shown.text)?.length, 1);
  assert.equal(Object.keys(shown.galley.tdomReadAs?.lines ?? {}).length, LITERAL.split('\n').length);
  assert.equal(shown.galley.tdomReadAs.quiet, true);
  assert.deepEqual(waiting(engine), []);
  const source = engine.getSource();
  await type(engine, source.indexOf('Gamma1') + 6, 'y');
  assert.ok(pageOf(engine, 'Gamma1y') > 3);
  assert.deepEqual(waiting(engine), []);
  // a key inside the literal: still text
  await type(engine, engine.getSource().indexOf('demo box') + 4, 'z');
  assert.deepEqual(waiting(engine), []);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [] });
  assert.equal(engine.shipPaintStray, false);
});

test('the same lines with the scanner switched off are code: the pages from there on wait', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const preamble = T`\usepackage{kkstandin}
\directlua{kkstandin_enabled = false}
`;
  const engine = await opened(t, doc(preamble, LITERAL), { canonical: true, files: SCANNER });
  assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
  const at = pageOf(engine, 'demo');
  assert.ok(at > 3, `the call stands on page ${at}`);
  waitsFrom(engine, at);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [at] });
  assert.equal(engine.shipPaintStray, false);
});

// The package itself (CTAN KKluaverb, in TeX Live from 2026): the same two
// readings with the real scanner and its own switch.
const kkluaverb = texReady && await promisify(execFile)('kpsewhich', ['KKluaverb.sty'])
  .then((found) => !!found.stdout.trim(), () => false);
const withoutKKluaverb = !texReady ? 'lualatex not installed' : !kkluaverb && 'KKluaverb not installed';

test('KKluaverb: a definition and a call between \\KKcodeS and \\KKcodeE mark no page', { skip: withoutKKluaverb }, async (t) => {
  const preamble = T`\usepackage{KKluaverb}
`;
  const gate = classifyDocument(PRE + preamble, body(LITERAL));
  assert.deepEqual([gate.safe, gate.reasons], [true, []]);
  const engine = await opened(t, doc(preamble, LITERAL), { canonical: true });
  assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
  const shown = engine.blocks.find((b) => b.text.includes('KKcodeS'));
  assert.ok(shown.text.includes('KKcodeE'), 'the literal is one block');
  assert.equal(shown.galley.tdomReadAs.quiet, true);
  assert.deepEqual(waiting(engine), []);
  await type(engine, engine.getSource().indexOf('demo box') + 4, 'z');
  assert.deepEqual(waiting(engine), []);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [] });
  assert.equal(engine.shipPaintStray, false);
});

test('KKluaverb: after \\KKvScanOff the same lines are code and the pages from there on wait', { skip: withoutKKluaverb }, async (t) => {
  const preamble = T`\usepackage{KKluaverb}
\KKvScanOff
`;
  const engine = await opened(t, doc(preamble, LITERAL), { canonical: true });
  assert.deepEqual([engine.mode, engine.modeReasons ?? []], ['structured', []]);
  const at = pageOf(engine, 'demo');
  waitsFrom(engine, at);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [at] });
  assert.equal(engine.shipPaintStray, false);
});

test('a call inside a block set by an isolated compile counts as written', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const box = T`\usepackage[most]{tcolorbox}
`;
  const run = T`\begin{tcolorbox}[breakable]
Boxed text.

\LiquidGlassBox{demo box}
\end{tcolorbox}`;
  const engine = await opened(t, doc(box + GLASS, run));
  assert.equal(engine.mode, 'structured');
  const painter = engine.blocks.find((b) => b.text.includes('tcolorbox'));
  assert.equal(painter.rescued, true, 'the box is set by an isolated compile');
  // (its lines are pictures: the page is found by the block)
  waitsFrom(engine, engine.getDisplayLists().find((dl) => dl.commands.some((c) => c.src === painter.id)).page);
});

// --------------------------------------------- the exact paper's account

test('paint no call of a block accounts for makes every page wait', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  // (a call the gate cannot read, early in the book, and one it can, late)
  const hidden = T`\csname AddToHookNext\endcsname{shipout/background}{\put(0,-\paperheight){\color{blue!25}\rule{\paperwidth}{\paperheight}}}`;
  const engine = await opened(t, doc(GLASS, T`\LiquidGlassBox{demo box}`, hidden), { canonical: true });
  assert.equal(engine.mode, 'structured');
  await settled(engine);
  const at = pageOf(engine, 'demo');
  const last = engine.pages.length;
  const painted = engine.canonical.last.shipPaint.pages;
  assert.ok(at > 3, `the call stands on page ${at}`);
  assert.deepEqual(painted, [1, at]);
  assert.equal(engine.shipPaintStray, true);
  assert.deepEqual(waiting(engine), Array.from({ length: last }, (_, i) => i + 1));
  // a key: the pages still wait
  let source = engine.getSource();
  await type(engine, source.indexOf('Delta6') + 6, 'x');
  assert.equal(waiting(engine).length, engine.pages.length);
  // the hidden call removed: the next exact paper shows no such page
  source = engine.getSource();
  await type(engine, source.indexOf(hidden), 'Plain.', hidden.length);
  await settled(engine);
  assert.deepEqual(engine.canonical.last.shipPaint, { pages: [at] });
  assert.equal(engine.shipPaintStray, false);
  waitsFrom(engine, at);
});

test('a watermark package: the replay ships every page with its paint, and a key is on that paper', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const before = { ship: process.env.TDOM_SHIP, pdf: process.env.TDOM_SHIP_PRIVATE_PDF };
  process.env.TDOM_SHIP = '1';
  process.env.TDOM_SHIP_PRIVATE_PDF = '1';
  t.after(() => {
    for (const [name, value] of [['TDOM_SHIP', before.ship], ['TDOM_SHIP_PRIVATE_PDF', before.pdf]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const fill = 'The survey team read each gauge twice and wrote both values in the register. ';
  const text = T`\documentclass{article}
\usepackage{draftwatermark}
\SetWatermarkText{PAINTED}
\begin{document}
` + Array.from({ length: 30 }, (_, i) => `Entry${i + 1}Start ${fill.repeat(7)}\n\n`).join('') + T`\end{document}
`;
  const engine = await opened(t, text, { canonical: true });
  assert.equal(engine.mode, 'structured');
  assert.equal(engine.previewPolicy, 'shipping-exact');
  const chainSettled = async () => {
    for (let i = 0; i < 2400 && !(engine.shipping?.info().baselineReady && engine.shipping.done &&
        engine.shipping.info().waveReady !== false); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(engine.shipping?.info().baselineReady, true, 'the chain certified its baseline');
  };
  await settled(engine);
  await chainSettled();
  const pageText = async (page) => (await promisify(execFile)('pdftotext',
    ['-f', String(page), '-l', String(page), engine.shipping.publishedPdf, '-'])).stdout;
  const pages = engine.shipping.baselinePages;
  assert.ok(pages >= 3, `${pages} pages`);
  // (the watermark is set at an angle: pdftotext gives its letters on lines of their own)
  const letters = (shown) => shown.replace(/\s/g, '');
  for (let page = 1; page <= pages; page++) assert.match(letters(await pageText(page)), /PAINTED/, `page ${page}`);

  const gen = engine.shipping.gen;
  const at = text.indexOf('Entry12Start') + 'Entry12Start'.length;
  await type(engine, at, 'q');
  for (let i = 0; i < 2400 && !(engine.shipping.gen > gen && engine.shipping.done &&
      engine.shipping.info().waveReady === true); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(engine.shipping.gen > gen, 'the key was replayed, not recompiled');
  assert.equal(engine.shipping.info().rejectReason, null);
  let seen = 0;
  for (let page = 1; page <= pages; page++) {
    const shown = await pageText(page);
    assert.match(letters(shown), /PAINTED/, `page ${page} after the key`);
    if (/Entry12Startq/.test(shown)) seen = page;
  }
  assert.ok(seen > 0, 'the typed character is on its page');
});
