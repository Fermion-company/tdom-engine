// tex64-internal #131: a command name typed letter by letter passes through
// a shorter command LuaLaTeX accepts (`\include` on the way to
// `\includegraphics`) that takes the `\end` after it as its argument and
// leaves the box open. The letters after it fail; the failing block holds the
// version from before the name (name-run.js), not that one, and the blocks
// after it come back at once instead of when the whole command is typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointEngine } from '../engine/checkpoint/engine-v3.js';
import { differByName, heldBeforeName, noteAcceptedVersion, restoreBaseChunks } from '../engine/checkpoint/name-run.js';
import { drain } from '../tools/harness.mjs';
import { texReady, provisionalLines, markerHits } from './helpers/paper-compare.js';

test('texts that differ only by the control word at one place', () => {
  const pre = '\\begin{figure}\n\\centering\n';
  const post = '\n\\end{figure}';
  assert.equal(differByName(pre + post, pre + '\\' + post), true);
  assert.equal(differByName(pre + post, pre + '\\inc' + post), true);
  assert.equal(differByName(pre + '\\in' + post, pre + '\\include' + post), true);
  assert.equal(differByName(pre + '\\include' + post, pre + '\\includeg' + post), true);
  assert.equal(differByName(pre + '\\includeg' + post, pre + '\\in' + post), true);
  // a name typed before another one
  assert.equal(differByName('A \\end{x}', 'A \\foo\\end{x}'), true);
  // anything past the name: a brace, a space, a second change
  assert.equal(differByName(pre + post, pre + '\\include{' + post), false);
  assert.equal(differByName(pre + post, pre + '\\include ' + post), false);
  assert.equal(differByName(pre + '\\in' + post, pre + '\\include' + post + 'x'), false);
  assert.equal(differByName('abc', 'abd'), false);
  // letters after `\\` are text, not a name
  assert.equal(differByName('a\\\\ b', 'a\\\\xy b'), false);
  // letters after a name typed into the text that follows it change that text
  assert.equal(differByName('A foo', 'A \\foo'), false);
});

// The bookkeeping alone, on galleys as the dispatcher sees them.
test('a failing block holds the balanced version only while the name is typed', () => {
  const pre = '\\begin{figure}\n\\centering\n';
  const post = '\n\\end{figure}';
  const chunks = new Map([['b2', { svg: 'A', v: 3, forGalley: 'hA' }]]);
  const block = { id: 'b2', text: pre + post, galley: null, galleyHash: 'hA' };
  const engine = { blocks: [block], chunks, groupBase: null };
  const version = (text, delta) => {
    block.text = text;
    const g = { state: { page: 1 }, labels: [], tdomGroupDelta: delta };
    noteAcceptedVersion(engine, block, g);
    return g;
  };
  block.galley = version(pre + post, 0);
  assert.equal(block.galley.tdomSourceText, pre + post);
  // `\in` fails: the block holds a copy of it
  const a = block.galley;
  block.galley = { ...a, tdomDeferred: true, tdomKeptOf: a };
  // `\include` is accepted and leaves the float open
  const p = version(pre + '\\include' + post, 1);
  assert.equal(engine.groupBase?.galley, a);
  assert.equal(engine.groupBase?.over, p);
  block.galley = p;
  chunks.set('b2', { svg: 'P', v: 4, forGalley: 'hP' });
  block.galleyHash = 'hP';
  block.text = pre + '\\includeg' + post;
  assert.equal(heldBeforeName(engine, 0)?.galley, a);
  restoreBaseChunks(engine, engine.groupBase);
  assert.deepEqual(chunks.get('b2'), { svg: 'A', v: 5, forGalley: 'hA' });
  // the accepted text itself failing (a timeout): kept as it is
  block.text = pre + '\\include' + post;
  assert.equal(heldBeforeName(engine, 0), null);
  // past the name (a brace typed): what the block keeps is not changed
  block.text = pre + '\\includegraphics{' + post;
  assert.equal(heldBeforeName(engine, 0), null);
  // once the balanced version is held, it is what the block keeps anyway
  block.text = pre + '\\includegr' + post;
  block.galley = { ...a, tdomDeferred: true, tdomKeptOf: a };
  assert.equal(heldBeforeName(engine, 0), null);
  // a balanced version accepted again forgets it
  version(pre + '\\includegraphics{x}' + post, 0);
  assert.equal(engine.groupBase, null);
  // and so does an edit of another block (the blocks after it, typeset
  // again unedited, do not)
  block.galley = version(pre + post, 0);
  block.galley = version(pre + '\\include' + post, 1);
  assert.ok(engine.groupBase);
  noteAcceptedVersion(engine, { id: 'b3', text: 'PARA-B', sourceChanged: false }, { tdomGroupDelta: 0 });
  assert.ok(engine.groupBase);
  noteAcceptedVersion(engine, { id: 'b1', text: 'PARA-A', sourceChanged: true }, { tdomGroupDelta: 0 });
  assert.equal(engine.groupBase, null);
});

test('a version that leaves a group open on purpose is not replaced', () => {
  const block = { id: 'b3', text: '\\bmp\nMINIA text.', galley: null, galleyHash: 'h0' };
  const engine = { blocks: [block], chunks: new Map(), groupBase: null };
  // the block opened the minipage before the edit too
  block.galley = { state: {}, labels: [], tdomGroupDelta: 1, tdomSourceText: block.text };
  block.text = '\\bmp\nMINIA text \\emph.';
  noteAcceptedVersion(engine, block, { state: {}, labels: [], tdomGroupDelta: 1 });
  assert.equal(engine.groupBase, null);
  // a balanced block whose edit is not a name
  block.galley = { state: {}, labels: [], tdomGroupDelta: 0, tdomSourceText: 'A text' };
  block.text = 'A \\begingroup text';
  noteAcceptedVersion(engine, block, { state: {}, labels: [], tdomGroupDelta: 1 });
  assert.equal(engine.groupBase, null);
});

const filler = String.raw`\newcount\k
\newcommand\filler[2]{\k=0 \loop\advance\k by 1 #1\the\k\ The quick brown fox jumps over the lazy dog and keeps running through the long field until the evening comes. \ifnum\k<#2 \repeat}`;
const doc = (box) => String.raw`\documentclass{article}
\usepackage{graphicx}
` + filler + String.raw`
\begin{document}
\section{One}
PARA-A \filler{a}{6}

` + box + String.raw`

PARA-B \filler{b}{30}

PARA-C \filler{c}{30} ENDMARK
\end{document}
`;

async function typeName(t, source, anchor, typed, markers = ['PARA-B', 'PARA-C', 'ENDMARK']) {
  const root = mkdtempSync(path.join(tmpdir(), 'tdom-name-run-'));
  const engine = new CheckpointEngine({ workDir: path.join(root, 'work') });
  engine.canonical.schedule = () => {};
  t.after(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.open(source);
  await drain(engine, 120_000);
  const look = (sofar) => {
    const pages = provisionalLines(engine);
    return { typed: sofar, pages: pages.length, base: engine.groupBase?.blockId ?? null,
      ...Object.fromEntries(markers.map((m) => [m, markerHits(pages, m).map((h) => h.page).join(',')])) };
  };
  const states = [look('')];
  let at = source.indexOf(anchor) + anchor.length;
  let sofar = '';
  for (const ch of typed) {
    await engine.edit(at, at, ch);
    at += ch.length;
    sofar += ch;
    states.push(look(sofar));
  }
  await drain(engine, 120_000);
  states.push(look(sofar + ' (settled)'));
  return states;
}

// Every key after `\include` until the closing brace: the paper as it was
// before the name, not one page (the figure) or four (the center).
for (const [name, box, anchor] of [
  ['a figure', '\\begin{figure}[htbp]\n\\centering\n\n\\end{figure}', '\\centering\n'],
  ['a center environment', '\\begin{center}\nCENTERED\n\n\\end{center}', 'CENTERED\n'],
]) {
  test(`typing \\includegraphics into ${name} keeps the blocks after it in place`, { skip: !texReady && 'lualatex not installed' }, async (t) => {
    const states = await typeName(t, doc(box), anchor, '\\includegraphics[width=4cm]{example-image}');
    const before = states[0];
    assert.equal(before.pages, 3, JSON.stringify(before));
    const held = states.filter((s) => s.typed.startsWith('\\includeg') && !s.typed.endsWith('}') && !s.typed.endsWith('(settled)'));
    assert.ok(held.length > 30, JSON.stringify(states.map((s) => s.typed)));
    const wrong = held.filter((s) => s.pages !== 3 || s['PARA-B'] !== before['PARA-B'] ||
      s['PARA-C'] !== before['PARA-C'] || s.ENDMARK !== before.ENDMARK);
    assert.deepEqual(wrong, [], JSON.stringify(states));
    const last = states.at(-1);
    assert.equal(last.pages, 3, JSON.stringify(states));
    assert.equal(last.ENDMARK, '3', JSON.stringify(states));
  });
}

// A block that opens a box on purpose (a macro's minipage, closed by a later
// block's macro): every version of it ends inside the box, none is balanced,
// so nothing is remembered and each failing version keeps the last one
// LuaLaTeX accepted, as before. (What is typed into such a box shows once
// the block that closes it is typeset again, as in v0.1.32: open-box-closure.)
test('a command typed into a block that opens a box on purpose is left as it was', { skip: !texReady && 'lualatex not installed' }, async (t) => {
  const source = String.raw`\documentclass{article}
\newcommand{\startnote}{\noindent\begin{minipage}{.6\linewidth}}
\newcommand{\stopnote}{\end{minipage}\par}
\begin{document}
PARA-A Introduction to the field guide.

\startnote
WEST. Observations from the west transect.

NOTES. Both crews followed the same protocol.
\stopnote

PARA-C End of the field guide. ENDMARK
\end{document}
`;
  const markers = ['WEST', 'NOTES', 'ENDMARK'];
  const states = await typeName(t, source, 'west transect.', ' \\textbf{TYPED}', markers);
  const changed = states.filter((s) => s.base || markers.some((m) => s[m] !== '1'));
  assert.deepEqual(changed, [], JSON.stringify(states));
});
